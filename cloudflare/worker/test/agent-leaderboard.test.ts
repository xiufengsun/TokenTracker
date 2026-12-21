import toolSummary from "../../migrations/0074_tool_summary.sql?raw";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import auth from "../../migrations/0003_account_auth.sql?raw";
import reports from "../../migrations/0030_public_reports.sql?raw";
import tools from "../../migrations/0061_leaderboard_tools.sql?raw";
import { leaderboard, snapshotBounds } from "../src/report-public";

const db = env.DB;
const stamp = "2026-12-01T00:00:00.000Z";
const blocked = new Set(["blocked"]);
const columns = [
  "codex", "claude", "gemini", "cursor", "kiro", "copilot", "kimi",
  "opencode", "openclaw", "hermes", "other",
];

beforeAll(async () => {
  for (const sql of [auth, reports, tools]) {
    const statements = sql.replace(/^--.*$/gm, "").split(";").filter(s => s.trim());
    await db.batch(statements.map(s => db.prepare(s)));
  }
  for (const stmt of toolSummary.trim().split(/;\s*(?=CREATE |$)/)) {
    if(stmt.trim()) await db.prepare(stmt).run();
  }
  // The all-tools leader has no Codex usage. A withdrawn and a blocked
  // account would win on raw tokens alone. Neither can occupy a place.
  const users: [string, number, number][] = [
    ["first", 0, 1000], ["hidden", 700, 200], ["blocked", 600, 250],
    ["anon", 500, 290], ["viewer", 100, 590], ["other", 500, 0],
  ];
  const { from_day, to_day } = await snapshotBounds(db, "week");
  for (const [i, [id, codex, claude]] of users.entries()) {
    await db.batch([
      db.prepare("INSERT INTO tt_auth_accounts(id,email,email_verified,created_at) VALUES (?,?,1,?)")
        .bind(id, id + "@example.invalid", stamp),
      db.prepare(`INSERT INTO tokentracker_user_settings
        (user_id,leaderboard_public,leaderboard_anonymous,display_name,created_at,updated_at)
        VALUES(?,?,?,?,?,?)`).bind(id, Number(id !== "hidden"), Number(id === "anon"), id, stamp, stamp),
      db.prepare(`INSERT INTO tokentracker_leaderboard_snapshots
        (period,from_day,to_day,user_id,rank,gpt_tokens,claude_tokens,total_tokens,
        is_public,display_name,avatar_url,estimated_cost_usd,generated_at)
        VALUES('week',?,?,?,?,?,?,?,1,'STALE','https://example.invalid/stale','100.00',?)`)
        .bind(from_day, to_day, id, i + 1, codex, claude, codex + claude, stamp),
    ]);
  }
});

function get(query: string) {
  return leaderboard(new Request("https://example.invalid/functions/tokentracker-leaderboard?period=week&" + query), db, blocked);
}

it("ranks new tools across the visible snapshot, independently of the page and active filter", async () => {
  for (const [id, n] of Object.entries({ hidden: 950, blocked: 900, anon: 230, viewer: 90 })) {
    await db.prepare("UPDATE tokentracker_leaderboard_snapshots SET tool_tokens=? WHERE user_id=?")
      .bind(JSON.stringify({ antigravity: n, "next-tool": 5 }), id).run();
  }
  const tools = [
    { source: "antigravity", tokens: 320, users: 2 },
    { source: "next-tool", tokens: 10, users: 2 },
  ];
  expect(await (await get("tools=1&limit=1")).json()).toMatchObject({ tools, total_entries: 4 });
  const page = await (await get("tools=1&agent=antigravity&limit=1&user_id=viewer")).json();
  expect(page).toMatchObject({
    tools, total_entries: 2, total_pages: 2,
    entries: [{ user_id: null, rank: 1, total_tokens: 230, is_anonymous: true }],
    me: { rank: 2, is_me: true, total_tokens: 90, all_tokens: 690, estimated_cost_usd: null,
      tool_tokens: { antigravity: 90, "next-tool": 5 } },
  });
  expect(await (await get("tools=1&agent=next-tool&offset=1&user_id=anon")).json())
    .toMatchObject({ tools, entries: [{ rank: 2, total_tokens: 5 }], me: null });
  expect(await (await get("tools=1&agent=future-tool")).json())
    .toMatchObject({ tools, entries: [], me: null, total_entries: 0 });
  expect((await get("tools=1&agent=bad%22slug")).status).toBe(400);
});

it("keeps legacy agent rows compact even after tools have been populated", async () => {
  const response = await get("agent=codex&user_id=viewer");
  const body = await response.json<{entries: Record<string, unknown>[]; me: Record<string, unknown>}>();
  expect(body).not.toHaveProperty("tools");
  expect(body.me).toEqual({
    rank: 3, user_id: "viewer", is_me: true, is_public: true, is_anonymous: false,
    display_name: "viewer", avatar_url: null, badge_count: 0, pro_active: false,
    total_tokens: 100, estimated_cost_usd: null,
  });
  expect(body.entries[2]).toEqual(body.me);
  expect(Object.keys(body.entries[0]).sort()).toEqual(Object.keys(body.me).sort());
});

it("ranks positive agent totals across pages, including the off-page viewer", async () => {
  const first = await get("agent=codex&limit=1&user_id=viewer");
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    agent: "codex", total_entries: 3, total_pages: 3,
    entries: [{ rank: 1, total_tokens: 500, user_id: null, is_anonymous: true,
      display_name: "Anonymous", avatar_url: null, is_me: false, pro_active: false, badge_count: 0 }],
    me: { user_id: "viewer", rank: 3, total_tokens: 100, estimated_cost_usd: null },
  });
  const second = await get("agent=codex&limit=2&offset=1&user_id=viewer");
  expect(await second.json()).toMatchObject({
    entries: [{ user_id: "other", rank: 2, total_tokens: 500 },
      { user_id: "viewer", rank: 3, total_tokens: 100, is_me: true }],
  });
  expect(await (await get("agent=claude&user_id=viewer")).json()).toMatchObject({
    agent: "claude", total_entries: 3, me: { rank: 2, total_tokens: 590 },
  });
  const legacy = await get("user_id=first");
  expect(await legacy.json()).toMatchObject({ me: { rank: 1, total_tokens: 1000 } });
});

it("does not identify anonymous, withdrawn, blocked, or zero-usage viewers", async () => {
  for (const id of ["anon", "hidden", "blocked", "first"]) {
    const body = await (await get("agent=codex&user_id=" + id)).text();
    expect(JSON.parse(body)).toMatchObject({ me: null, total_entries: 3 });
    expect(body).not.toContain("STALE");
    expect(body).not.toContain("example.invalid");
    expect(body).not.toContain('"user_id":"' + id + '"');
  }
  await db.prepare("UPDATE tokentracker_user_settings SET leaderboard_public=0 WHERE user_id='viewer'").run();
  try {
    expect(await (await get("agent=codex&user_id=viewer")).json()).toMatchObject({ total_entries: 2, me: null });
  } finally {
    await db.prepare("UPDATE tokentracker_user_settings SET leaderboard_public=1 WHERE user_id='viewer'").run();
  }
});

it("accepts the desktop agent columns and preserves counts for empty pages", async () => {
  for (const agent of columns) {
    const result = await get("agent=" + agent + "&offset=999");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ agent, entries: [] });
  }
  expect(await (await get("agent=kimi&user_id=viewer")).json()).toMatchObject({
    entries: [], me: null, total_entries: 0, total_pages: 0,
  });
  expect(await (await get("agent=claude&offset=999&user_id=first")).json()).toMatchObject({
    entries: [], me: { rank: 1 }, total_entries: 3,
  });
  for (const value of ["__proto__", "constructor", "invalid", ""]) {
    expect((await get("agent=" + value)).status).toBe(400);
  }
});

it("returns only the top three badges and never decorates anonymous rows", async () => {
  for (let i = 1; i <= 4; i++) {
    await db.batch([
      db.prepare("INSERT INTO tokentracker_badge_catalog VALUES(?,?,0,1,2,3,4)").bind("b"+i, i),
      db.prepare("INSERT INTO tokentracker_user_badges(user_id,badge_id,tier) VALUES ('viewer',?,?),('anon',?,?)")
        .bind("b"+i, i, "b"+i, i),
    ]);
  }
  await db.prepare("UPDATE tokentracker_leaderboard_snapshots SET tool_tokens=json_object('codex',gpt_tokens)").run();
  const body = await (await get("agent=codex&tools=1&user_id=viewer&limit=1")).json();
  expect(body).toMatchObject({
    entries: [{ is_anonymous: true, badges: [], badge_count: 0, pro_active: false }],
    me: { badge_count: 4, badges: [{ id: "b4", tier: 4 }, { id: "b3", tier: 3 }, { id: "b2", tier: 2 }] },
  });
  expect(JSON.stringify(body)).not.toMatch(/badge_json|has_pro/);
});

it("rechecks consent after a D1 read interruption without retrying SQL errors", async () => {
  let attempts = 0;
  const read = (message: string) => leaderboard(
    new Request("https://example.invalid/functions/tokentracker-leaderboard?period=week&tools=1&user_id=viewer"),
    {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        if (++attempts === 1) {
          await db.prepare("UPDATE tokentracker_user_settings SET leaderboard_public=0 WHERE user_id='viewer'").run();
          throw new Error(message);
        }
        return db.batch(statements);
      },
    } as D1Database,
    blocked,
  );
  try {
    const result = await read("D1_ERROR: internal error");
    expect(await result.json()).toMatchObject({ me: null, total_entries: 3 });
    attempts = 0;
    await expect(read("D1_ERROR: no such column: tool_tokens: SQLITE_ERROR")).rejects.toThrow("no such column");
    expect(attempts).toBe(1);
  } finally {
    await db.prepare("UPDATE tokentracker_user_settings SET leaderboard_public=1 WHERE user_id='viewer'").run();
  }
});
