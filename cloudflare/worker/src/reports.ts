import { getAccountId, verifiedSessionClaims } from "./auth";
import {
  readMembership,
  membershipFromRow,
  membershipQuery,
  type Membership,
} from "./billing-membership";
import { accountReport, reportJson } from "./report-account";
import { leaderboard, publicBlocklist } from "./report-public";
import { profileReport } from "./report-profile";
import { skillsReport } from "./report-skills";
import badgeSvg from "./report-badge";
import embedSvg from "./report-embed";

import { reportJob } from "./report-jobs";
import { telemetry } from "./report-telemetry";
import { likes, visibility } from "./report-social";
import { wrappedShare } from "./report-wrapped-share";
import { wrappedEvent } from "./report-wrapped-event";
import { wrappedEntry, type WrappedEntryEnv } from "./report-wrapped-entry";

declare const __TT_RELEASE_COMMIT__: string;

const accountKinds = new Set([
  "summary",
  "daily",
  "hourly",
  "monthly",
  "wrapped",
  "heatmap",
  "devices",
  "limits",
  "model-breakdown",
  "skills",
]);
const publicKinds = new Set([
  "leaderboard",
  "leaderboard-profile",
  "badge-svg",
  "embed-svg",
  "profile-likes",
]);
type ReportEnv = Pick<Env, "DB"> & WrappedEntryEnv & {
  LEADERBOARD_BLOCKED_USER_IDS?: string;
  LEADERBOARD_REFRESH_SECRET?: string;
  TOKENTRACKER_BILLING_ENVIRONMENT?: string;
};

export async function dispatchReports(
  req: Request,
  env: ReportEnv,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const match = /^\/(?:functions\/)?tokentracker-(.+)$/.exec(
    new URL(req.url).pathname,
  );
  if (!match) return null;
  const name = match[1];
  if (name === "wrapped-event") return wrappedEvent(req, env.DB);
  if (name === "wrapped-entry") return wrappedEntry(req, env);
  const kind = name.startsWith("account-") ? name.slice(8) : "";
  if (
    !accountKinds.has(kind) &&
    !publicKinds.has(name) &&
    ![
      "telemetry",
      "wrapped-share",
      "public-visibility",
      "user-badges-refresh",
      "leaderboard-refresh",
    ].includes(name)
  )
    return null;
  if (req.method === "OPTIONS")
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods":
          name === "telemetry"
            ? "POST, OPTIONS"
            : kind === "skills" ||
                name === "wrapped-share" ||
                name === "public-visibility" ||
                name === "profile-likes"
              ? "GET, POST, OPTIONS"
              : "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
      },
    });
  let stage = "dispatch";
  const windowOverload = (error: unknown) =>
    error instanceof Error &&
    /D1 DB is overloaded\. Too many resources consumed within a 10 second window/i.test(
      error.message + " " + String(error.cause ?? ""),
    );
  async function readAfterOverload<T>(read: () => Promise<T>) {
    try {
      return await read();
    } catch (error) {
      if (req.method !== "GET" || !windowOverload(error) || req.signal.aborted)
        throw error;
      await scheduler
        .wait(10_000 + Math.floor(Math.random() * 1000), { signal: req.signal })
        .catch(() => {
          throw error;
        });
      if (req.signal.aborted) throw error;
      const result = await read();
      console.info("report read resumed after D1 overload", {
        report: name,
        stage,
      });
      return result;
    }
  }
  function reportFailure(error: unknown) {
    const message = error instanceof Error ? error.message : "";
    const category = /overload|queue is full/i.test(message)
      ? "overload"
      : /timeout|timed out|deadline/i.test(message)
        ? "timeout"
        : /too many (sql|subrequests)|exceeded.*limit/i.test(message)
          ? "limit"
          : /overflow|malformed json/i.test(message)
            ? "result"
            : /\bD1_(ERROR|EXEC_ERROR)\b/.test(message)
              ? "d1"
              : "other";
    console.error(
      JSON.stringify({
        event: "report_failure",
        report: name,
        stage,
        category,
        ray: req.headers.get("cf-ray")?.match(/^[\da-f]+-[A-Z]{3}$/i)?.[0],
      }),
    );
  }
  try {
    if (name === "wrapped-share") return await wrappedShare(req, env);
    if (name === "leaderboard-refresh" || name === "user-badges-refresh")
      return await reportJob(req, env, name);
    if (name === "telemetry") return await telemetry(req, env.DB);
    if (name === "public-visibility") {
      const user = await getAccountId(req, env);
      return user
        ? await visibility(req, env.DB, user)
        : reportJson({ error: "Unauthorized" }, 401);
    }
    if (publicKinds.has(name)) {
      const blocked = publicBlocklist(env);
      if (!blocked)
        return reportJson(
          { error: "Leaderboard configuration unavailable" },
          503,
        );
      if (name === "profile-likes")
        return await likes(req, env.DB, await getAccountId(req, env), blocked);
      if (name === "badge-svg") return await badgeSvg(req, env.DB, blocked);
      if (name === "embed-svg") return await embedSvg(req, env.DB, blocked);
      if (name === "leaderboard") {
        stage = "leaderboard";
        const result = await readAfterOverload(() =>
          leaderboard(req, env.DB, blocked),
        );
        if (typeof __TT_RELEASE_COMMIT__ !== "undefined")
          result.headers.set("X-TT-Worker-Commit", __TT_RELEASE_COMMIT__);
        return result;
      }
      if (req.method !== "GET")
        return reportJson({ error: "Method not allowed" }, 405);
      return await profileReport(
        req,
        env.DB,
        await getAccountId(req, env),
        blocked,
        ctx,
      );
    }
    if (req.method !== "GET" && !(kind === "skills" && req.method === "POST"))
      return reportJson({ error: "Method not allowed" }, 405);
    stage = "account";
    if (kind === "skills") {
      const user = await getAccountId(req, env);
      return user
        ? await skillsReport(req, env.DB, user)
        : reportJson({ error: "Unauthorized" }, 401);
    }
    const environment = env.TOKENTRACKER_BILLING_ENVIRONMENT || "live";
    if (environment !== "live" && environment !== "sandbox")
      throw new Error("Unrecognized billing environment");
    // Check the signed session and its plan together. Legacy tokens retain
    // the local account and pending deletion checks in getAccountId.
    const account = await readAfterOverload(async () => {
      const claims = await verifiedSessionClaims(req, env);
      if (!claims) {
        const id = await getAccountId(req, env);
        return id ? { id, checked: false as const } : null;
      }
      const db = env.DB.withSession("first-primary");
      const [owner, plan] = await db.batch<{ user_id: string } | Membership>([
        db
          .prepare(
            "SELECT user_id FROM tt_auth_sessions WHERE id=? AND user_id=? AND expires_at>unixepoch()",
          )
          .bind(claims.sid, claims.sub),
        db.prepare(membershipQuery("?", "?")).bind(claims.sub, environment),
      ]);
      const identity = owner.results[0];
      if (
        !identity ||
        !("user_id" in identity) ||
        identity.user_id !== claims.sub
      )
        return null;
      const row = plan.results[0];
      return {
        id: claims.sub,
        checked: true as const,
        row: row && "status" in row ? row : null,
      };
    });
    if (!account) return reportJson({ error: "Unauthorized" }, 401);
    const user = account.id;
    stage = "membership";
    let membership;
    try {
      membership = account.checked
        ? membershipFromRow(account.row)
        : await readAfterOverload(() =>
            readMembership(env.DB, user, environment),
          );
    } catch (error) {
      reportFailure(error);
      return reportJson(
        { error: "Cloud access unavailable", code: "cloud_access_unavailable" },
        503,
      );
    }
    if (
      kind === "limits" ||
      (!membership.can_read_cloud &&
        new URL(req.url).searchParams.get("device_scope") === "single_if_free")
    ) {
      const blocked = publicBlocklist(env);
      if (!blocked || !env.TOKENTRACKER_BILLING_ENVIRONMENT)
        return reportJson({ error: "Cloud access unavailable" }, 503);
      if (blocked.has(user.toLowerCase()))
        return reportJson({ error: "Account blocked" }, 403);
    }
    stage = "usage";
    return await readAfterOverload(async () => {
      try {
        return await accountReport(req, env.DB, user, kind, membership);
      } catch (error) {
        const reason =
          error instanceof Error
            ? error.message + " " + String(error.cause ?? "")
            : "";
        if (
          !/network connection lost|connection (?:reset|closed)|ECONNRESET/i.test(
            reason,
          ) ||
          req.signal.aborted
        )
          throw error;
        return accountReport(req, env.DB, user, kind, membership);
      }
    });
  } catch (error) {
    reportFailure(error);
    const reason =
      error instanceof Error
        ? error.message + " " + String(error.cause ?? "")
        : "";
    if (
      windowOverload(error) ||
      /D1 DB (?:is overloaded|exceeded its CPU time limit)/i.test(reason)
    ) {
      const response = reportJson(
        { error: "Report temporarily unavailable" },
        503,
      );
      response.headers.set("Retry-After", "10");
      return response;
    }
    return reportJson({ error: "Report unavailable" }, 500);
  }
}
