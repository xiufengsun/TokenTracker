import { reportJson } from "./report-account";
export interface PublicEnv {
  DB: D1Database;
  LEADERBOARD_BLOCKED_USER_IDS?: string;
}

export function publicBlocklist(env: PublicEnv): Set<string> | null {
  if (typeof env.LEADERBOARD_BLOCKED_USER_IDS !== "string") return null;
  return new Set(
    env.LEADERBOARD_BLOCKED_USER_IDS.toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}
export async function snapshotBounds(db: D1Database, period: string) {
  const now = new Date();
  if (period === "week") {
    now.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
    const from_day = now.toISOString().slice(0, 10);
    now.setUTCDate(now.getUTCDate() + 6);
    return { from_day, to_day: now.toISOString().slice(0, 10) };
  }
  if (period === "month")
    return {
      from_day: now.toISOString().slice(0, 7) + "-01",
      to_day: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
        .toISOString()
        .slice(0, 10),
    };
  return (
    (await db
      .prepare(
        "SELECT from_day,to_day FROM tokentracker_leaderboard_snapshots WHERE period='total' ORDER BY to_day DESC LIMIT 1",
      )
      .first<{ from_day: string; to_day: string }>()) ?? {
      from_day: "2024-01-01",
      to_day: now.toISOString().slice(0, 10),
    }
  );
}
export function publicName(name: string | null | undefined) {
  // OAuth providers can supply an email instead of a display name.
  return typeof name === "string" && name.trim() && !name.includes("@")
    ? name.trim()
    : "TokenTracker User";
}

// Snapshots supply usage, never consent or identity. Don't fall back to a
// previous name, avatar, or the account view's email-derived display name.
export const publicMembers = `
  SELECT s.user_id,s.leaderboard_anonymous AS is_anonymous,
    CASE WHEN s.leaderboard_anonymous=1 THEN 'Anonymous'
         ELSE coalesce(nullif(trim(s.display_name),''),json_extract(a.profile,'$.name')) END AS display_name,
    CASE WHEN s.leaderboard_anonymous=0 THEN coalesce(s.avatar_url,json_extract(a.profile,'$.avatar_url')) END AS avatar_url,
    CASE WHEN s.leaderboard_anonymous=0 AND s.show_github_url=1 THEN s.github_url END AS github_url
  FROM tokentracker_user_settings s JOIN tt_auth_accounts a ON a.id=s.user_id
  WHERE s.leaderboard_public=1 AND s.leaderboard_anonymous IN (0,1)`;

// A profile and its likes are available only to named, ranked members.
export const publicProfile = `
  SELECT * FROM (${publicMembers}) p WHERE p.user_id=?1 AND p.is_anonymous=0
    AND EXISTS(SELECT 1 FROM tokentracker_leaderboard_snapshots WHERE user_id=?1)`;

const boardFrom = `
  FROM tokentracker_leaderboard_snapshots r JOIN (${publicMembers}) p ON p.user_id=r.user_id`;
const boardWhere = `
  WHERE r.period=?1 AND r.from_day=?2 AND r.to_day=?3
    AND (?4='[]' OR lower(r.user_id) NOT IN (SELECT value FROM json_each(?4)))`;

const visibleBoard = boardFrom + boardWhere;

const toolGroups = `SELECT t.key AS source,sum(t.value) AS tokens,count(*) AS users
  ${boardFrom}
  JOIN json_each(r.tool_tokens) t ${boardWhere}
  AND t.value>0 GROUP BY t.key ORDER BY tokens DESC,source`;
const listTools = `SELECT json_group_array(json_object('source',source,'tokens',tokens,'users',users))
  FROM (${toolGroups})`;
const countsFromSnapshot = `SELECT count(*) ${visibleBoard}`;
async function audienceHash(blocked: Set<string>) {
  if (!blocked.size) return "empty";
  const encoded = new TextEncoder().encode(JSON.stringify([...blocked].sort()));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
  return Array.from(hash, (x) => x.toString(16).padStart(2, "0")).join("");
}
export async function publishBoardTotals(
  db: D1Database,
  period: string,
  from: string,
  to: string,
  stamp: string,
  blocked: Set<string>,
) {
  const hash = "consent-v1:" + (await audienceHash(blocked));
  await db
    .prepare(
      `INSERT INTO report_board_totals(period,from_day,to_day,generated_at,audience,entries,tools)
    SELECT ?1,?2,?3,?6,?5,(${countsFromSnapshot}),(${listTools})
    WHERE EXISTS (SELECT 1 FROM tokentracker_leaderboard_snapshots
      WHERE period=?1 AND from_day=?2 AND to_day=?3 AND generated_at=?6)
      AND NOT EXISTS (SELECT 1 FROM tokentracker_leaderboard_snapshots WHERE period=?1
        AND (to_day>?3 OR (to_day=?3 AND generated_at>?6)))
    ON CONFLICT(period) DO UPDATE SET from_day=excluded.from_day,to_day=excluded.to_day,
      generated_at=excluded.generated_at,audience=excluded.audience,entries=excluded.entries,tools=excluded.tools
      WHERE excluded.generated_at>=report_board_totals.generated_at`,
    )
    .bind(period, from, to, JSON.stringify([...blocked]), hash, stamp)
    .run();
}
const cachedTotals =
  "FROM report_board_totals WHERE period=?1 AND from_day=?2 AND to_day=?3 AND audience=?5";

// Never select a stale identity or expose a stable user ID on an anonymous row.
const snapshotFields = `
  r.period,r.from_day,r.to_day,r.generated_at,r.total_tokens,r.estimated_cost_usd,
  r.gpt_tokens,r.claude_tokens,r.gemini_tokens,r.cursor_tokens,r.opencode_tokens,
  r.openclaw_tokens,r.hermes_tokens,r.kiro_tokens,r.copilot_tokens,r.kimi_tokens,r.other_tokens,
  CASE WHEN p.is_anonymous=0 THEN p.user_id END AS user_id,p.user_id IS NOT NULL AS is_public,
  p.is_anonymous,p.display_name,p.avatar_url,p.github_url`;

const throughTarget = `(r.rank,r.user_id) <= (SELECT rank,user_id FROM tokentracker_leaderboard_snapshots
  WHERE period=?1 AND from_day=?2 AND to_day=?3 AND user_id=?5)`;

interface DbSnapshot extends Record<string, unknown> {
  badge_json?: string;
  has_pro?: number;
  tool_tokens?: string | null;
  user_id: string | null;
  display_name: string | null;
  avatar_url: string | null;
  github_url: string | null;
  is_public: number;
  is_anonymous: number | null;
  rank?: number | null;
  generated_at: string;
  total_tokens: number;
  estimated_cost_usd: string | null;
  gpt_tokens: number | null;
  claude_tokens: number | null;
  gemini_tokens: number | null;
  cursor_tokens: number | null;
  hermes_tokens: number | null;
  copilot_tokens: number | null;
}
function publicRow(row: DbSnapshot, position?: number) {
  return {
    ...row,
    rank: position ?? row.rank ?? null,
    is_public: row.is_public === 1,
    is_anonymous: row.is_anonymous === 1,
    display_name: row.is_public ? publicName(row.display_name) : null,
    estimated_cost_usd:
      row.estimated_cost_usd == null ? null : Number(row.estimated_cost_usd),
  };
}
export type Snapshot = ReturnType<typeof publicRow>;

// For an individual profile or badge, count only currently visible rows
// through the target's stored position using the snapshot_rank index.
export async function snapshotRow(
  db: D1Database,
  id: string,
  period: string,
  from: string,
  to: string,
  blocked: Set<string>,
) {
  if (blocked.has(id.toLowerCase())) return null;
  const raw = await snapshotStatement(
    db,
    id,
    period,
    from,
    to,
    blocked,
  ).first<DbSnapshot>();
  return raw ? publicRow(raw) : null;
}
type Reader = Pick<D1Database, "prepare">;
export function snapshotStatement(
  db: Reader,
  id: string,
  period: string,
  from: string,
  to: string,
  blocked: Set<string>,
) {
  return db
    .prepare(
      `SELECT ${snapshotFields},
      CASE WHEN p.user_id IS NOT NULL THEN
        (SELECT count(*) ${visibleBoard} AND ${throughTarget})
      END AS rank
      FROM tokentracker_leaderboard_snapshots r
      LEFT JOIN (${publicMembers} AND s.user_id=?5 AND s.leaderboard_anonymous=0) p ON p.user_id=r.user_id
      WHERE r.period=?1 AND r.from_day=?2 AND r.to_day=?3 AND r.user_id=?5`,
    )
    .bind(period, from, to, JSON.stringify([...blocked]), id);
}
export function badgesStatement(db: Reader, id: string, self: boolean) {
  return db
    .prepare(
      `SELECT json_object('id',b.badge_id,'tier',tier,'metric_value',metric_value,
    'thresholds',json_array(bronze,silver,gold,diamond),'lower_is_better',json(CASE WHEN lower_is_better THEN 'true' ELSE 'false' END),
    'next_threshold',CASE tier WHEN 4 THEN NULL WHEN 3 THEN diamond WHEN 2 THEN gold WHEN 1 THEN silver ELSE bronze END,
    'achieved',json_object('bronze',bronze_at,'silver',silver_at,'gold',gold_at,'diamond',diamond_at),
    'serials',json_object('bronze',bronze_no,'silver',silver_no,'gold',gold_no,'diamond',diamond_no),
    'meta',json(meta),'updated_at',updated_at) AS payload FROM tokentracker_user_badges b JOIN tokentracker_badge_catalog c USING(badge_id)
    WHERE user_id=? AND (? OR tier>=1) ORDER BY tier DESC,sort_order`,
    )
    .bind(id, Number(self));
}
export async function fullBadges(db: Reader, id: string, self: boolean) {
  const rows = await badgesStatement(db, id, self).all<{ payload: string }>();
  return rows.results.map((r) => JSON.parse(r.payload));
}
// Only these two internal expressions can be used for billing lookups.
function proEligibility(owner: "u.value" | "p.user_id", at: "?2" | "'now'") {
  return `EXISTS (
      SELECT 1 FROM tokentracker_cloud_policy WHERE environment='live' AND phase='active'
      AND hosting_mode='hosted' AND julianday(launch_at)<=julianday(${at}))
      AND NOT EXISTS (SELECT 1 FROM tokentracker_user_settings WHERE user_id=${owner} AND leaderboard_anonymous)
      AND (EXISTS (SELECT 1 FROM tokentracker_cloud_payments WHERE user_id=${owner} AND environment='live'
        AND julianday(starts_at)<=julianday(${at}) AND julianday(ends_at)>julianday(${at})
        AND revoked_at IS NULL AND refunded_cents<amount_cents) OR EXISTS (
          SELECT 1 FROM tokentracker_cloud_gift_grants WHERE user_id=${owner} AND environment='live'
          AND julianday(starts_at)<=julianday(${at}) AND julianday(ends_at)>julianday(${at}) AND revoked_at IS NULL))`;
}

export function proStatement(db: Reader, ids: string[]) {
  return db
    .prepare(
      `SELECT value AS uid FROM json_each(?) u WHERE ${proEligibility("u.value", "?2")}`,
    )
    .bind(JSON.stringify(ids), new Date().toISOString());
}
function highlight(req: Request, p: URLSearchParams) {
  const id = p.get("user_id") || p.get("userId");
  if (id) return id;
  const h = req.headers.get("Authorization");
  if (!h?.startsWith("Bearer ")) return null;
  try {
    // Legacy highlighting only. Never used for access or private profile fields.
    const payload = JSON.parse(
      atob(h.slice(7).split(".")[1].replace(/-/g, "+").replace(/_/g, "/")),
    );
    return String(payload.sub || payload.user_id || "") || null;
  } catch {
    return null;
  }
}
function toolPageSql(fields: string, score: string) {
  return `WITH ordered AS MATERIALIZED (
    SELECT json_group_array(r.rowid ORDER BY ${score} DESC,r.rank,r.user_id) AS slots,
      count(*) AS total,max(r.generated_at) AS stamp,
      max(r.rowid) FILTER (WHERE r.user_id=?7) AS pin
    ${boardFrom} ${boardWhere} AND ${score}>0
  ), page AS (
    SELECT ${fields},n.key+1 AS rank,${score} AS score
    FROM ordered o CROSS JOIN json_each(o.slots) n
    CROSS JOIN tokentracker_leaderboard_snapshots r JOIN (${publicMembers}) p ON p.user_id=r.user_id
    WHERE r.rowid=n.value
      AND (n.key+1 BETWEEN ?5 AND ?6 OR n.value=o.pin)
      AND (n.key+1 BETWEEN ?5 AND ?6 OR p.is_anonymous=0)
    LIMIT CASE WHEN (SELECT pin FROM ordered) IS NULL THEN ?6-?5+1 ELSE -1 END
  )
  SELECT p.*,o.total,o.stamp FROM ordered o LEFT JOIN page p ON 1 ORDER BY p.rank`;
}

// The binding can also return an opaque internal error. Limit retries to
// idempotent DB reads. Each new batch checks current consent and visibility.
async function leaderboardRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const message = String(error);
      if (
        /10 second window/i.test(message) ||
        attempt >= 2 ||
        /SQLITE_(ERROR|CONSTRAINT|MISMATCH)|no such (table|column)|syntax error|bind parameter/i.test(
          message,
        )
      ) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, attempt === 0 ? 250 : 1000),
      );
    }
  }
}

export async function leaderboard(
  req: Request,
  db: D1Database,
  blocked: Set<string>,
  billing = true,
): Promise<Response> {
  const p = new URL(req.url).searchParams,
    period = p.get("period") || "week";
  const limit = Math.min(100, parseInt(p.get("limit") || "20") || 20),
    offset = parseInt(p.get("offset") || "0") || 0;
  if (limit <= 0 || offset < 0 || !Number.isSafeInteger(offset + limit))
    return reportJson({ error: "Invalid leaderboard page" }, 400);
  const { from_day, to_day } = await leaderboardRead(() =>
    snapshotBounds(db, period),
  );
  const id = highlight(req, p);
  const agent = p.get("agent");
  const includeTools = p.get("tools") === "1";
  const args = [period, from_day, to_day, JSON.stringify([...blocked])];
  const audience = "consent-v1:" + (await audienceHash(blocked));
  const fixedColumn = agent && agentColumns.get(agent);
  if (
    agent !== null &&
    (!/^(?:pi-|prime-agent-)?[a-z0-9][a-z0-9_-]{0,63}$/.test(agent) ||
      !["week", "month", "total"].includes(period))
  )
    return reportJson({ error: "Unknown leaderboard agent or period" }, 400);

  // Use the same consent and blocklist predicates for the tool totals, page
  // and pinned row. The batch is a single D1 read snapshot. No raw log reads.
  const queries: D1PreparedStatement[] = [];
  // Resolve decorations for visible rows in this same snapshot. No account
  // identifiers or billing details are added to the payload of anonymous rows.
  const fields =
    snapshotFields +
    (includeTools ? ",r.tool_tokens" : "") +
    `,
    CASE WHEN p.is_anonymous=0 THEN (
      SELECT json_group_array(json_object('id',b.badge_id,'tier',b.tier)
        ORDER BY b.tier DESC,c.sort_order)
      FROM tokentracker_user_badges b JOIN tokentracker_badge_catalog c USING(badge_id)
      WHERE b.user_id=p.user_id AND b.tier>=1
    ) ELSE '[]' END AS badge_json,
    CASE WHEN p.is_anonymous=0 THEN ${billing ? proEligibility("p.user_id", "'now'") : "0"} ELSE 0 END AS has_pro`;
  if (agent) {
    // Identifiers only come from agentColumns. All other keys are bound paths.
    // Older agent requests use legacy groups. In the tools view, rank by
    // exactly the same key as the summary, even when a legacy column exists.
    const useMap = includeTools || !fixedColumn;
    const path = useMap ? ['$."' + agent + '"'] : [];
    const exact = "json_extract(r.tool_tokens,?8)";
    const score = !useMap
      ? "r." + fixedColumn
      : fixedColumn
        ? `CASE WHEN r.tool_tokens IS NULL THEN r.${fixedColumn} ELSE ${exact} END`
        : exact;
    queries.push(
      db
        .prepare(toolPageSql(fields, score))
        .bind(...args, offset + 1, offset + limit, id, ...path),
    );
  } else {
    queries.push(
      db
        .prepare(
          `SELECT ${fields} ${visibleBoard} ORDER BY r.rank,r.user_id LIMIT ?5 OFFSET ?6`,
        )
        .bind(...args, limit, offset),
    );
    if (id) {
      queries.push(
        db
          .prepare(
            `SELECT count(*) AS total, count(*) FILTER (WHERE ${throughTarget}) AS public_rank
          ${visibleBoard}`,
          )
          .bind(...args, id),
        db
          .prepare(
            `SELECT ${fields} ${visibleBoard} AND r.user_id=?5 AND p.is_anonymous=0`,
          )
          .bind(...args, id),
      );
    } else {
      queries.push(
        db
          .prepare(
            `SELECT coalesce((SELECT entries ${cachedTotals}),(${countsFromSnapshot})) AS total`,
          )
          .bind(...args, audience),
      );
    }
  }
  if (includeTools) {
    queries.push(
      db
        .prepare(
          `SELECT coalesce((SELECT tools ${cachedTotals}),(${listTools})) AS payload`,
        )
        .bind(...args, audience),
    );
  }
  let batch: D1Result[];
  try {
    batch = await leaderboardRead(() => db.batch(queries));
  } catch (error) {
    // Self-hosted installations can omit the billing schema.
    if (
      billing &&
      /no such table: (?:main\.)?tokentracker_cloud_/i.test(String(error))
    ) {
      return leaderboard(req, db, blocked, false);
    }
    throw error;
  }
  const [page, count] = batch;
  const { total, public_rank, stamp } = (agent ? page : count).results[0] as {
    total: number;
    public_rank?: number;
    stamp?: string;
  };
  if (agent && !fixedColumn && !total && !includeTools)
    return reportJson({ error: "Unknown leaderboard agent or period" }, 400);

  const records = page.results as DbSnapshot[];
  const rows = (
    agent ? records.filter((row) => row.rank != null) : records
  ).map((row, index) => {
    if (!agent) return publicRow(row, offset + index + 1);
    const { score, total: _total, stamp: _stamp, ...rest } = row;
    return publicRow({
      ...rest,
      all_tokens: row.total_tokens,
      total_tokens: Number(score),
      estimated_cost_usd: null,
    });
  });
  const visible = agent
    ? rows.filter((r) => r.rank! > offset && r.rank! <= offset + limit)
    : rows;
  const me =
    !agent && id ? (batch[2].results[0] as DbSnapshot | undefined) : null;
  const my = agent
    ? rows.find((r) => r.user_id && r.user_id === id)
    : me
      ? publicRow(me, public_rank)
      : null;
  const decorate = ({ badge_json, has_pro, ...r }: Snapshot) => {
    const badges = JSON.parse(badge_json ?? "[]") as {
      id: string;
      tier: number;
    }[];
    const earned = { badges: badges.slice(0, 3), badge_count: badges.length };
    const pro_active = has_pro === 1;
    // Preserve the compact agent response used by existing clients. New
    // comparison fields are opt-in, including for the off-page viewer.
    if (agent && !includeTools) {
      const {
        rank,
        user_id,
        is_public,
        is_anonymous,
        display_name,
        avatar_url,
        total_tokens,
      } = r;
      return {
        rank,
        user_id,
        is_public,
        is_anonymous,
        display_name,
        avatar_url,
        total_tokens,
        badge_count: earned.badge_count,
        pro_active,
        estimated_cost_usd: null,
      };
    }
    return {
      ...r,
      ...(includeTools
        ? { tool_tokens: r.tool_tokens ? JSON.parse(r.tool_tokens) : null }
        : {}),
      ...earned,
      pro_active,
    };
  };
  return reportJson({
    ...(agent ? { agent } : {}),
    ...(includeTools
      ? {
          tools: JSON.parse(
            String(
              (batch[batch.length - 1].results[0] as { payload: string })
                .payload,
            ),
          ),
        }
      : {}),
    entries: visible.map((r) => ({
      ...decorate(r),
      is_me: my?.user_id === r.user_id,
    })),
    me: my ? { ...decorate(my), ...(agent ? { is_me: true } : {}) } : null,
    total_entries: total,
    total_pages: Math.ceil(total / limit),
    from: from_day,
    to: to_day,
    generated_at: stamp ?? visible[0]?.generated_at ?? my?.generated_at ?? null,
  });
}

// Public Agent rankings use the same source groups as report-refresh. Never use
// a request value as a SQL identifier.
const agentColumns = new Map([
  ["codex", "gpt_tokens"],
  ["claude", "claude_tokens"],
  ["gemini", "gemini_tokens"],
  ["cursor", "cursor_tokens"],
  ["kiro", "kiro_tokens"],
  ["copilot", "copilot_tokens"],
  ["kimi", "kimi_tokens"],
  ["opencode", "opencode_tokens"],
  ["openclaw", "openclaw_tokens"],
  ["hermes", "hermes_tokens"],
  ["other", "other_tokens"],
]);
