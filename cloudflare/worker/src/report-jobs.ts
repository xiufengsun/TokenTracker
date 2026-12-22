import { maintainHourlyHistory, maintenanceHealth } from "./hourly-maintenance";
import { maintenanceIdentity } from "./maintenance-identity";
import { limitedText } from "./limited-body";
import { getAccountId } from "./auth";
import { reportJson } from "./report-account";
import { refreshAchievements } from "./report-achievements";
import { refreshCommunity } from "./report-community";
import {
  pruneSnapshots,
  detectAnomalies,
  queueSummary,
  quarantineAudit,
  reconcileQueue,
} from "./report-moderation";
import { publicBlocklist } from "./report-public";
import {
  ReportBackfillPending,
  buildingTotal,
  prepareReportDays,
  refreshRanking,
  repairSmallDays,
} from "./report-refresh";
import type { RankPeriod } from "./report-refresh";
import type { PublicEnv } from "./report-public";
type JobEnv = PublicEnv & { LEADERBOARD_REFRESH_SECRET?: string };
const kinds = ["week", "month", "total"] as const;

// Bound D1 work per tick. Alternate current and historical dates so a long
// replay cannot delay a new week or starve old uploads.
async function maintainReports(env: JobEnv, allowPacking: boolean): Promise<unknown> {
  const db = env.DB;
  if (await buildingTotal(db)) return { skipped: true };
  // A community aggregation uses a consistent rollup generation. Writing
  // rollups during that run would invalidate its publication guard.
  if (
    await db
      .prepare(
        `SELECT 1 FROM community_refresh_guard g
    WHERE julianday(g.started_at)>julianday('now')-10.0/1440 AND NOT EXISTS (
      SELECT 1 FROM community_snapshot WHERE id='total' AND generated_at>=g.started_at
    )`,
      )
      .first()
  )
    return;
  const deadline = Date.now() + 45000;
  const priorities = [
    "current",
    "tracked",
    "current",
    "oldest",
    "current",
  ] as const;
  for (let batch = 0; batch < 40 && Date.now() < deadline; batch++) {
    if (batch) await new Promise((resolve) => setTimeout(resolve, 350));
    const priority = priorities[batch % priorities.length];
    if (
      priority !== "oldest" &&
      (await repairSmallDays(db, priority === "current"))
    )
      continue;
    if (await prepareReportDays(db, 1, undefined, priority)) break;
  }

  // Catch up a missed publication, even after a deployment or a UTC rollover.
  // One board per tick keeps expensive lifetime work off the weekly path.
  for (const period of kinds) {
    const maxAge = period === "total" ? 360 : 30;
    const stale = await db
      .prepare(
        `SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM tokentracker_leaderboard_snapshots WHERE period=?1
      AND to_day>=date('now') AND from_day<=date('now')
      AND generated_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now',?2)
    )`,
      )
      .bind(period, "-" + maxAge + " minutes")
      .first();
    if (
      stale ||
      (period === "total" &&
        (await db
          .prepare(
            "SELECT 1 FROM report_refresh_claim WHERE kind='total-requested'",
          )
          .first()))
    ) {
      const result = await refreshRanking(env, period);
      if (!result.skipped || period === "total") return result;
    }
  }
  if (
    !(await db
      .prepare(
        `SELECT 1 FROM community_snapshot WHERE id='total'
      AND generated_at >= date('now')
      AND generated_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-60 minutes')
      AND NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='community-requested' AND started_at>generated_at)`,
      )
      .first())
  ) {
    return refreshCommunity(db);
  }
  // A terminated invocation may never reach a catch handler. The claim
  // predates every badge write and only the owning run records completion.
  // Recover a stranded claim after 30 minutes, even without a queued request.
  // If the six-hour trigger did not run at all, allow the same grace period.
  const pending = await db
    .prepare(
      `SELECT CASE WHEN c.kind='badges' THEN 'badges-requested' ELSE c.kind END AS kind
    FROM report_refresh_claim c
    WHERE c.kind IN ('moderation-requested','badges-requested','badges')
      AND NOT EXISTS (SELECT 1 FROM report_dirty_days)
      AND (c.kind='moderation-requested' OR (
        NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='badges-legacy-authority') AND (
          (c.kind='badges-requested' AND NOT EXISTS (
            SELECT 1 FROM report_refresh_claim active WHERE active.kind='badges' AND (
              julianday(active.started_at)>julianday('now','-5 minutes') OR (
                julianday(active.started_at)>julianday('now','-15 minutes')
                AND NOT EXISTS (SELECT 1 FROM report_refresh_claim done
                  WHERE done.kind='badges-completed' AND done.started_at>=active.started_at)))))
          OR (c.kind='badges' AND julianday(c.started_at)<=julianday('now','-30 minutes')
            AND NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='badges-completed'
              AND started_at>=c.started_at AND julianday(started_at)>julianday('now','-390 minutes')))
        )))
    ORDER BY c.started_at LIMIT 1`,
    )
    .first<string>("kind");
  if (pending)
    return scheduledReports(
      pending === "badges-requested" ? "32 */6 * * *" : "41 * * * *",
      env,
    );

  if (allowPacking && Date.now() < deadline) await maintainHourlyHistory(db, deadline);
}

export async function scheduledReports(
  cron: string,
  env: JobEnv,
  { allowPacking = true } = {},
) {
  // Replay a deferred moderation or badge job as soon as the queue drains.
  if (cron === "32 */6 * * *" || cron === "41 * * * *") {
    const kind =
      cron === "32 */6 * * *" ? "badges-requested" : "moderation-requested";
    const now = new Date().toISOString();
    try {
      // A busy badge claim can return zero. Only the guarded completion
      // transaction inside refreshAchievements may acknowledge its request.
      if (cron === "32 */6 * * *") return await refreshAchievements(env.DB);
      const result = await detectAnomalies(env.DB);
      await env.DB.prepare(
        "DELETE FROM report_refresh_claim WHERE kind=? AND started_at<=?",
      )
        .bind(kind, now)
        .run();
      return result;
    } catch (error) {
      if (!(error instanceof ReportBackfillPending)) throw error;
      await env.DB.prepare(
        `INSERT INTO report_refresh_claim(kind,started_at) VALUES (?,?)
        ON CONFLICT(kind) DO NOTHING`,
      )
        .bind(kind, now)
        .run();
      return { skipped: true, caught_up: false };
    }
  }
  switch (cron) {
    case "7,37 * * * *":
      return await refreshRanking(env, "week");
    case "17,47 * * * *":
      return await refreshRanking(env, "month");
    case "23 */6 * * *":
      return await refreshRanking(env, "total");
    case "17 * * * *":
      return await refreshCommunity(env.DB);
    case "*/10 * * * *": // Old triggers can fire while the schedule propagates.
    case "*/2 * * * *":
      return await maintainReports(env, allowPacking && cron === "*/2 * * * *");
    case "12 4 * * *":
      return { pruned: (await pruneSnapshots(env.DB)).meta.changes };
    default:
      throw new Error("Unknown report schedule");
  }
}

async function privileged(req: Request, env: JobEnv) {
  const supplied = req.headers.get("x-refresh-secret"),
    expected = env.LEADERBOARD_REFRESH_SECRET;
  if (!supplied || !expected) return false;
  const hash = (s: string) =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([hash(supplied), hash(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export async function reportJob(req: Request, env: JobEnv, name: string) {
  const params = new URL(req.url).searchParams;
  if (
    req.method === "GET" &&
    name === "user-badges-refresh" &&
    params.get("status") === "1"
  ) {
    if (!(await privileged(req, env)))
      return reportJson({ error: "Unauthorized" }, 401);
    return reportJson(
      await env.DB.prepare(
        `SELECT
      (SELECT started_at FROM report_refresh_claim WHERE kind='badges-requested') AS requested_at,
      (SELECT started_at FROM report_refresh_claim WHERE kind='badges-completed') AS completed_at`,
      ).first(),
    );
  }
  if (req.method === "GET" && name === "leaderboard-refresh") {
    if (params.get("maintenance") === "1") {
      if (!(await privileged(req, env)) && !(await maintenanceIdentity(req)))
        return reportJson({ error: "Unauthorized" }, 401);
      return reportJson(await maintenanceHealth(env.DB));
    }
    if (params.get("quarantine_audit") === "1")
      return reportJson(await quarantineAudit(env.DB, publicBlocklist(env)));
    if (params.get("anomalies") === "1")
      return reportJson(await queueSummary(env.DB));
  }
  if (req.method !== "POST")
    return reportJson({ error: "Method not allowed" }, 405);
  const admin = await privileged(req, env);
  const legacy = req.headers.get("x-tokentracker-legacy-hop") === "insforge";
  async function enqueue(kind: string, location: string) {
    const requested = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO report_refresh_claim(kind,started_at) VALUES (?,?)
      ON CONFLICT(kind) DO UPDATE SET started_at=max(started_at,excluded.started_at)`,
    )
      .bind(kind, requested)
      .run();
    const response = reportJson(
      {
        ok: true,
        result: {
          queued: true,
          requested_at: requested,
        },
      },
      202,
    );
    response.headers.set("Location", location);
    response.headers.set(
      "Retry-After",
      kind === "badges-requested" ? "600" : "60",
    );
    return response;
  }
  if (name === "user-badges-refresh") {
    if (!admin) return reportJson({ error: "Unauthorized" }, 401);
    if (legacy) return await enqueue("badges-requested", "?status=1");
    const start = Date.now();
    try {
      const result = await refreshAchievements(env.DB);
      return reportJson({
        ok: true,
        ms: Date.now() - start,
        result,
      });
    } catch (error) {
      if (error instanceof ReportBackfillPending)
        return await enqueue("badges-requested", "?status=1");
      throw error;
    }
  }
  if (!admin && !(await getAccountId(req, env)))
    return reportJson({ error: "unauthorized" }, 401);
  const raw = await limitedText(req, 65536);
  if (raw === null) return reportJson({ error: "Request too large" }, 413);
  let b: Record<string, unknown>;
  try {
    b = raw === "" ? {} : JSON.parse(raw);
  } catch {
    return reportJson({ error: "Invalid JSON body" }, 400);
  }
  if (!b || typeof b !== "object" || Array.isArray(b))
    return reportJson({ error: "Invalid JSON body" }, 400);
  if (
    !admin &&
    (b.scan_anomalies === true ||
      b.force_refresh === true ||
      b.anti_cheat_reconcile_at !== undefined ||
      b.refresh_community === true)
  )
    return reportJson(
      { error: "privileged anti-cheat operation required" },
      403,
    );
  if (b.refresh_community === true) {
    if (legacy)
      return await enqueue(
        "community-requested",
        "https://api.tokentracker.cc/functions/tokentracker-community-models",
      );
    try {
      return reportJson({
        ok: true,
        result: await refreshCommunity(env.DB),
      });
    } catch (error) {
      if (error instanceof ReportBackfillPending)
        return reportJson(
          {
            ok: false,
            error: "Community rollup is incomplete",
          },
          503,
        );
      throw error;
    }
  }
  if (!admin && b.period !== "week")
    return reportJson({ error: "signed-in users may only refresh week" }, 403);
  if (b.anti_cheat_reconcile_at !== undefined) {
    if (
      typeof b.anti_cheat_reconcile_at !== "string" ||
      !Number.isFinite(Date.parse(b.anti_cheat_reconcile_at))
    )
      return reportJson({ error: "invalid anti-cheat queue timestamp" }, 400);
    const reconciled = await reconcileQueue(env.DB, b.anti_cheat_reconcile_at);
    return reconciled
      ? reportJson(reconciled)
      : reportJson(
          { error: "anti-cheat queue changed during snapshot reconciliation" },
          409,
        );
  }
  let scan;
  if (b.scan_anomalies === true) {
    try {
      scan = await detectAnomalies(env.DB);
    } catch (error) {
      if (error instanceof ReportBackfillPending)
        return enqueue("moderation-requested", "?anomalies=1");
      throw error;
    }
  }
  const periods = kinds.includes(b.period as RankPeriod)
    ? [b.period as RankPeriod]
    : kinds;
  const results: Record<string, unknown> = {};
  for (const period of periods) {
    if (admin && legacy && period === "total") {
      const requested = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO report_refresh_claim VALUES ('total-requested',?)
        ON CONFLICT(kind) DO UPDATE SET started_at=max(started_at,excluded.started_at)`,
      )
        .bind(requested)
        .run();
      results[period] = {
        queued: true,
        requested_at: requested,
      };
      const response = reportJson(
        {
          ok: true,
          results,
          ...(scan ? { scan } : {}),
        },
        202,
      );
      response.headers.set(
        "Location",
        "https://api.tokentracker.cc/functions/tokentracker-leaderboard?period=total",
      );
      response.headers.set("Retry-After", "600");
      return response;
    }
    results[period] = await refreshRanking(
      env,
      period,
      b.force_refresh === true,
    );
  }
  return reportJson({
    ok: true,
    results,
    ...(scan ? { scan } : {}),
  });
}
