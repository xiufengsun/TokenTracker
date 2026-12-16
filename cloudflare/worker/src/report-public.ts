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
  const raw = await db
    .prepare(`SELECT ${snapshotFields},
      CASE WHEN p.user_id IS NOT NULL THEN
        (SELECT count(*) ${visibleBoard} AND ${throughTarget})
      END AS rank
      FROM tokentracker_leaderboard_snapshots r
      LEFT JOIN (${publicMembers} AND s.user_id=?5 AND s.leaderboard_anonymous=0) p ON p.user_id=r.user_id
      WHERE r.period=?1 AND r.from_day=?2 AND r.to_day=?3 AND r.user_id=?5`)
    .bind(period, from, to, JSON.stringify([...blocked]), id)
    .first<DbSnapshot>();
  return raw ? publicRow(raw) : null;
}
export async function fullBadges(db: D1Database, id: string, self: boolean) {
  const rows = await db
    .prepare(
      `SELECT json_object('id',b.badge_id,'tier',tier,'metric_value',metric_value,
    'thresholds',json_array(bronze,silver,gold,diamond),'lower_is_better',json(CASE WHEN lower_is_better THEN 'true' ELSE 'false' END),
    'next_threshold',CASE tier WHEN 4 THEN NULL WHEN 3 THEN diamond WHEN 2 THEN gold WHEN 1 THEN silver ELSE bronze END,
    'achieved',json_object('bronze',bronze_at,'silver',silver_at,'gold',gold_at,'diamond',diamond_at),
    'serials',json_object('bronze',bronze_no,'silver',silver_no,'gold',gold_no,'diamond',diamond_no),
    'meta',json(meta),'updated_at',updated_at) AS payload FROM tokentracker_user_badges b JOIN tokentracker_badge_catalog c USING(badge_id)
    WHERE user_id=? AND (? OR tier>=1) ORDER BY tier DESC,sort_order`,
    )
    .bind(id, Number(self))
    .all<{ payload: string }>();
  return rows.results.map((r) => JSON.parse(r.payload));
}
export async function proBadges(db: D1Database, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const now = new Date().toISOString();
  try {
    const rows = await db
      .prepare(
        `SELECT value AS uid FROM json_each(?) u WHERE EXISTS (
      SELECT 1 FROM tokentracker_cloud_policy WHERE environment='live' AND phase='active'
      AND hosting_mode='hosted' AND julianday(launch_at)<=julianday(?2))
      AND NOT EXISTS (SELECT 1 FROM tokentracker_user_settings WHERE user_id=u.value AND leaderboard_anonymous)
      AND (EXISTS (SELECT 1 FROM tokentracker_cloud_payments WHERE user_id=u.value AND environment='live'
        AND julianday(starts_at)<=julianday(?2) AND julianday(ends_at)>julianday(?2)
        AND revoked_at IS NULL AND refunded_cents<amount_cents) OR EXISTS (
          SELECT 1 FROM tokentracker_cloud_gift_grants WHERE user_id=u.value AND environment='live'
          AND julianday(starts_at)<=julianday(?2) AND julianday(ends_at)>julianday(?2) AND revoked_at IS NULL))`,
      )
      .bind(JSON.stringify(ids), now)
      .all<{ uid: string }>();
    return new Set(rows.results.map((r) => r.uid));
  } catch {
    return new Set<string>();
  } // Old deployments render the leaderboard without Pro adornments on a billing error.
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
export async function leaderboard(
  req: Request,
  db: D1Database,
  blocked: Set<string>,
) {
  const p = new URL(req.url).searchParams,
    period = p.get("period") || "week";
  const limit = Math.min(100, parseInt(p.get("limit") || "20") || 20),
    offset = parseInt(p.get("offset") || "0") || 0;
  if (limit <= 0 || offset < 0)
    return reportJson({ error: "Failed to fetch leaderboard" }, 500);
  const { from_day, to_day } = await snapshotBounds(db, period);
  const id = highlight(req, p);
  const agent = p.get("agent");
  const includeTools = p.get("tools") === "1";
  const args = [period, from_day, to_day, JSON.stringify([...blocked])];
  const fixedColumn = agent && agentColumns.get(agent);
  if (agent !== null && (!/^(?:pi-|prime-agent-)?[a-z0-9][a-z0-9_-]{0,63}$/.test(agent) ||
    !["week", "month", "total"].includes(period)))
    return reportJson({ error: "Unknown leaderboard agent or period" }, 400);

  // Use the same consent and blocklist predicates for the tool totals, page
  // and pinned row. The batch is a single D1 read snapshot. No raw log reads.
  const queries: D1PreparedStatement[] = [];
  const fields = snapshotFields + (includeTools ? ",r.tool_tokens" : "");
  if (agent) {
    // Identifiers only come from agentColumns. All other keys are bound paths.
    // Older agent requests use legacy groups. In the tools view, rank by
    // exactly the same key as the summary, even when a legacy column exists.
    const useMap = includeTools || !fixedColumn;
    const path = useMap ? ['$."' + agent + '"'] : [];
    const scoreAt = (slot: number) => {
      if (!useMap) return "r." + fixedColumn;
      const exact = `json_extract(r.tool_tokens,?${slot})`;
      return fixedColumn
        ? `CASE WHEN r.tool_tokens IS NULL THEN r.${fixedColumn} ELSE ${exact} END`
        : exact;
    };
    const score = scoreAt(8);
    queries.push(db.prepare(`
      WITH ranked AS (
        SELECT r.user_id, ${score} AS score,
          row_number() OVER (ORDER BY ${score} DESC,r.rank,r.user_id) AS position
        ${visibleBoard} AND ${score}>0
      )
      SELECT ${fields}, n.position AS rank, n.score
      ${boardFrom} JOIN ranked n ON n.user_id=r.user_id ${boardWhere}
        AND (n.position BETWEEN ?5 AND ?6 OR (r.user_id=?7 AND p.is_anonymous=0))
      ORDER BY n.position`)
      .bind(...args, offset + 1, offset + limit, id, ...path));
    queries.push(db.prepare(`SELECT count(*) AS total,max(r.generated_at) AS stamp
      ${visibleBoard} AND ${scoreAt(5)}>0`).bind(...args, ...path));
  } else {
    queries.push(db.prepare(`SELECT ${fields} ${visibleBoard} ORDER BY r.rank,r.user_id LIMIT ?5 OFFSET ?6`)
      .bind(...args, limit, offset));
    if (id) {
      queries.push(
        db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE ${throughTarget}) AS public_rank
          ${visibleBoard}`).bind(...args, id),
        db.prepare(`SELECT ${fields} ${visibleBoard} AND r.user_id=?5 AND p.is_anonymous=0`)
          .bind(...args, id),
      );
    } else {
      queries.push(db.prepare(`SELECT count(*) AS total ${visibleBoard}`).bind(...args));
    }
  }
  if (includeTools) {
    queries.push(db.prepare(`SELECT t.key AS source,sum(t.value) AS tokens,count(*) AS users
      ${boardFrom} JOIN json_each(r.tool_tokens) t ${boardWhere}
      AND t.value>0 GROUP BY t.key ORDER BY tokens DESC,source`).bind(...args));
  }
  const batch = await db.batch(queries);
  const [page, count] = batch;
  const { total, public_rank, stamp } = count.results[0] as {
    total: number; public_rank?: number; stamp?: string;
  };
  if (agent && !fixedColumn && !total && !includeTools)
    return reportJson({ error: "Unknown leaderboard agent or period" }, 400);

  const rows = (page.results as DbSnapshot[]).map((row, index) => {
    if (!agent) return publicRow(row, offset + index + 1);
    const { score, ...rest } = row;
    return publicRow({ ...rest, all_tokens: row.total_tokens, total_tokens: Number(score),
      estimated_cost_usd: null });
  });
  const visible = agent ? rows.filter(r => r.rank! > offset && r.rank! <= offset + limit) : rows;
  const me = !agent && id ? batch[2].results[0] as DbSnapshot | undefined : null;
  const my = agent ? rows.find(r => r.user_id && r.user_id === id) : me ? publicRow(me, public_rank) : null;
  const ids = [
    ...new Set([...visible, my].flatMap((r) => r?.user_id ? [r.user_id] : [])),
  ];
  const pro = await proBadges(db, ids);
  const badges = new Map<
    string,
    { badges: { id: string; tier: number }[]; badge_count: number }
  >();
  if (ids.length) {
    const rs = await db
      .prepare(
        `SELECT b.user_id,b.badge_id,b.tier FROM tokentracker_user_badges b JOIN tokentracker_badge_catalog c USING(badge_id)
      WHERE user_id IN (SELECT value FROM json_each(?)) AND tier>=1 ORDER BY b.user_id,tier DESC,sort_order`,
      )
      .bind(JSON.stringify(ids))
      .all<{ user_id: string; badge_id: string; tier: number }>();
    for (const r of rs.results) {
      const b = badges.get(r.user_id) ?? { badges: [], badge_count: 0 };
      b.badge_count++;
      if (b.badges.length < 3) b.badges.push({ id: r.badge_id, tier: r.tier });
      badges.set(r.user_id, b);
    }
  }
  const decorate = (r: Snapshot) => {
    const earned = (r.user_id && badges.get(r.user_id)) || { badges: [], badge_count: 0 };
    const pro_active = r.user_id !== null && pro.has(r.user_id);
    // Preserve the compact agent response used by existing clients. New
    // comparison fields are opt-in, including for the off-page viewer.
    if (agent && !includeTools) {
      const { rank, user_id, is_public, is_anonymous, display_name, avatar_url, total_tokens } = r;
      return { rank, user_id, is_public, is_anonymous, display_name, avatar_url, total_tokens,
        badge_count: earned.badge_count, pro_active, estimated_cost_usd: null };
    }
    return {
      ...r,
      ...(includeTools ? { tool_tokens: r.tool_tokens ? JSON.parse(r.tool_tokens) : null } : {}),
      ...earned,
      pro_active,
    };
  };
  return reportJson({
    ...(agent ? { agent } : {}),
    ...(includeTools ? { tools: batch[batch.length - 1].results } : {}),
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
