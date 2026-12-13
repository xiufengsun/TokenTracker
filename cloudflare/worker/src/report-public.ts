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

const visibleBoard = `
  FROM tokentracker_leaderboard_snapshots r JOIN (${publicMembers}) p ON p.user_id=r.user_id
  WHERE r.period=?1 AND r.from_day=?2 AND r.to_day=?3
    AND (?4='[]' OR lower(r.user_id) NOT IN (SELECT value FROM json_each(?4)))`;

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
  if (agent !== null)
    return agentLeaderboard(db, blocked, agent, period, from_day, to_day, limit, offset, id);
  const args = [period, from_day, to_day, JSON.stringify([...blocked])];
  // Reuse the count scan for the highlighted member's position. The caller
  // supplies an untrusted identifier, so resolve it only against the named list.
  const queries = [
    db
      .prepare(`SELECT ${snapshotFields} ${visibleBoard} ORDER BY r.rank,r.user_id LIMIT ?5 OFFSET ?6`)
      .bind(...args, limit, offset),
  ];
  if (id) {
    queries.push(
      db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE ${throughTarget}) AS public_rank
        ${visibleBoard}`).bind(...args, id),
      db.prepare(`SELECT ${snapshotFields} ${visibleBoard} AND r.user_id=?5 AND p.is_anonymous=0`)
        .bind(...args, id),
    );
  } else {
    queries.push(db.prepare(`SELECT count(*) AS total ${visibleBoard}`).bind(...args));
  }
  const [page, count, highlightRow] = await db.batch(queries);
  const visible = (page.results as DbSnapshot[]).map((row, index) =>
    publicRow(row, offset + index + 1),
  );
  const { total, public_rank } = count.results[0] as { total: number; public_rank?: number };
  const me = highlightRow?.results[0] as DbSnapshot | undefined;
  const my = me ? publicRow(me, public_rank) : null;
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
  const decorate = (r: Snapshot) => ({
    ...r,
    ...((r.user_id && badges.get(r.user_id)) || { badges: [], badge_count: 0 }),
    pro_active: r.user_id !== null && pro.has(r.user_id),
  });
  return reportJson({
    entries: visible.map((r) => ({
      ...decorate(r),
      is_me: my?.user_id === r.user_id,
    })),
    me: my ? decorate(my) : null,
    total_entries: total,
    total_pages: Math.ceil(total / limit),
    from: from_day,
    to: to_day,
    generated_at: visible[0]?.generated_at ?? my?.generated_at ?? null,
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

async function agentLeaderboard(
  db: D1Database,
  blocked: Set<string>,
  agent: string,
  period: string,
  from: string,
  to: string,
  limit: number,
  offset: number,
  viewer: string | null,
) {
  const column = agentColumns.get(agent);
  if (!column || !["week", "month", "total"].includes(period))
    return reportJson({ error: "Unknown leaderboard agent or period" }, 400);

  // Consent and exclusions precede ranking. The page and the viewer's row
  // come from one snapshot, even when the viewer is on a different page.
  const { results } = await db.prepare(`
    WITH ranked AS (
      SELECT r.user_id, r.${column} AS total_tokens, r.generated_at,
        s.leaderboard_anonymous AS anonymous,
        row_number() OVER (ORDER BY r.${column} DESC, r.rank, r.user_id) AS rank
      FROM tokentracker_leaderboard_snapshots r
      JOIN tokentracker_user_settings s ON s.user_id=r.user_id
      JOIN tt_auth_accounts a ON a.id=r.user_id
      WHERE r.period=?1 AND r.from_day=?2 AND r.to_day=?3 AND r.${column}>0
        AND s.leaderboard_public=1 AND s.leaderboard_anonymous IN (0,1)
        AND (?4='[]' OR lower(r.user_id) NOT IN (SELECT value FROM json_each(?4)))
    ), selected AS (
      SELECT * FROM ranked WHERE rank BETWEEN ?5 AND ?6 OR (user_id=?7 AND anonymous=0)
    )
    SELECT n.total_entries, n.generated_at, p.rank, p.total_tokens, p.anonymous,
      CASE WHEN p.anonymous=0 THEN p.user_id END AS user_id,
      CASE WHEN p.anonymous=0 THEN coalesce(s.display_name,json_extract(a.profile,'$.name')) END AS display_name,
      CASE WHEN p.anonymous=0 THEN coalesce(s.avatar_url,json_extract(a.profile,'$.avatar_url')) END AS avatar_url,
      CASE WHEN p.anonymous=0 THEN (SELECT count(*) FROM tokentracker_user_badges b
        JOIN tokentracker_badge_catalog c USING(badge_id) WHERE b.user_id=p.user_id AND b.tier>=1) ELSE 0 END AS badge_count
    FROM (SELECT count(*) AS total_entries, max(generated_at) AS generated_at FROM ranked) n
    LEFT JOIN selected p ON true
    LEFT JOIN tokentracker_user_settings s ON s.user_id=p.user_id
    LEFT JOIN tt_auth_accounts a ON a.id=p.user_id
    ORDER BY p.rank`)
    .bind(period, from, to, JSON.stringify([...blocked]), offset + 1, offset + limit, viewer)
    .all<{
      total_entries: number;
      generated_at: string | null;
      rank: number | null;
      total_tokens: number;
      anonymous: number;
      user_id: string | null;
      display_name: string | null;
      avatar_url: string | null;
      badge_count: number;
    }>();
  const { total_entries, generated_at } = results[0];
  const pro = await proBadges(db, results.flatMap(r => r.user_id ? [r.user_id] : []));
  const rows = results.flatMap(r => {
    if (r.rank === null) return [];
    const name = r.display_name?.trim();
    return [{
      rank: r.rank,
      user_id: r.user_id,
      is_public: true,
      is_anonymous: Boolean(r.anonymous),
      display_name: r.anonymous ? "Anonymous" : name && !name.includes("@") ? name : "TokenTracker User",
      avatar_url: r.avatar_url,
      badge_count: r.badge_count,
      pro_active: r.user_id !== null && pro.has(r.user_id),
      is_me: r.user_id !== null && r.user_id === viewer,
      total_tokens: r.total_tokens,
      // Snapshots have an all-tools cost only.
      estimated_cost_usd: null,
    }];
  });
  return reportJson({
    agent, from, to, generated_at, total_entries,
    total_pages: Math.ceil(total_entries / limit),
    entries: rows.filter(r => r.rank > offset && r.rank <= offset + limit),
    me: rows.find(r => r.is_me) ?? null,
  });
}
