import decemberPricingMigration from "../../migrations/0095_december_2026_postpromo_report_rates.sql?raw";
import { hourlySchema } from "./hourly-schema";
import profileGeneration from "../../migrations/0071_profile_generation.sql?raw";
import cacheConsent from "../../migrations/0081_consent_cache_invalidation.sql?raw";
import toolSummary from "../../migrations/0074_tool_summary.sql?raw";
import { scheduledReports } from "../src/report-jobs";
import incremental from "../../migrations/0080_incremental_reports.sql?raw";
import costSchema from "../../migrations/0043_usage_cost_coverage.sql?raw";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import api from "../src/index";
import snapshots from "../../migrations/0001_community_snapshot.sql?raw";
import social from "../../migrations/0031_social_telemetry.sql?raw";
import rollup from "../../migrations/0032_report_rollup.sql?raw";
import catalog from "../../migrations/0033_badge_catalog.sql?raw";
import { refreshCommunity } from "../src/report-community";
import { refreshAchievements } from "../src/report-achievements";
import { rebuildReportDayStatements, refreshRanking } from "../src/report-refresh";
import moderation from "../../migrations/0034_report_moderation.sql?raw";
import {detectAnomalies,pruneSnapshots,quarantineAudit,reconcileQueue} from "../src/report-moderation";
import { beforeAll, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import hourly from "../../migrations/0002_hourly.sql?raw";
import devices from "../../migrations/0010_devices.sql?raw";
import auth from "../../migrations/0003_account_auth.sql?raw";
import publics from "../../migrations/0030_public_reports.sql?raw";
import tools from "../../migrations/0061_leaderboard_tools.sql?raw";
import usageSeparation from "../../migrations/0075_device_usage_separation.sql?raw";
import { accountReport } from "../src/report-account";
import { accountUsage, reportClock } from "../src/report-usage";
import { dispatchReports } from "../src/reports";
import { likes, visibility } from "../src/report-social";
import { snapshotBounds } from "../src/report-public";
import { profileReport } from "../src/report-profile";
import {publicRowCost} from "../src/report-public-pricing";
import { computeRowCost, getUsageModelPricing } from "../src/report-pricing";
import legacyPricing from "../../../dashboard/edge-patches/tokentracker-account-daily.ts?raw";
import workerPricing from "../src/report-pricing.ts?raw";

const user = "e42d4c42-4760-418b-ba5f-57f02c80cb74";
const other = "00cbaa31-af42-477b-8357-d82c31dc6008";
const t = "2026-11-01T05:30:00.000000Z",
  t2 = "2026-11-01T06:30:00.000000Z";
const d1 = "74e83859-e839-4c26-942e-840df46c1211",
  d2 = "fbdde808-21dd-4180-a598-c22657fdb828";
const db = env.DB;
const allowed = { status: "active", phase: "preview", can_read_cloud: true };
beforeAll(async () => {
  for (const sql of [
    snapshots,
    hourly,
    devices,
    usageSeparation,
    auth,
    publics,
    tools,
    social,
    catalog,
  ]) {
    const statements = sql
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .filter((s) => s.trim());
    await db.batch(statements.map((s) => db.prepare(s)));
  }
  const split = rollup
    .trim()
    .replace(/^--.*$/gm, "")
    .split(
      /;\s*(?=CREATE (?:TABLE|TRIGGER|INDEX)|INSERT INTO report_dirty_days SELECT DISTINCT substr\((?:hour_start|bucket_start),1,10\) FROM tokentracker_(?:hourly|account_session_states) WHERE true ON CONFLICT|$)/,
    );
  for (const stmt of split.filter((s) => s.trim()))
    await db.prepare(stmt).run();
  for(const ddl of costSchema.replace(/^--.*$/gm,"").split(";").filter(v=>v.trim())) await env.DB.prepare(ddl).run();
  for (const stmt of moderation.trim().split(/;\s*(?=CREATE |INSERT INTO tokentracker_anticheat|$)/).filter(s=>s.trim())) {
    await db.prepare(stmt).run();
  }
  for (const ddl of incremental.replace(/^--.*$/gm, "").split(/;\s*(?=CREATE |DROP |INSERT OR IGNORE INTO community_platform_build|$)/)) {
    if (ddl.trim()) await db.prepare(ddl).run();
  }
  for (const stmt of (toolSummary+profileGeneration+cacheConsent).replace(/^--.*$/gm,"").trim().split(/;\s*(?=CREATE |$)/)) {
    if(stmt.trim()) await db.prepare(stmt).run();
  }
  await hourlySchema(db, true);
  await account(user);
  await account(other);
  for (const d of [d1, d2, "revoked", "otherdev"]) {
    await db
      .prepare(
        "INSERT INTO tokentracker_devices(id,user_id,device_name,revoked_at,created_at) VALUES (?,?,?,?,?)",
      )
      .bind(
        d,
        d === "otherdev" ? other : user,
        d,
        d === "revoked" ? t : null,
        t,
      )
      .run();
    await db
      .prepare("INSERT INTO tokentracker_device_machine(device_id,machine_cluster_id) VALUES (?,?)")
      .bind(d, d2)
      .run();
  }
  for (const [d, src, n, at] of [
    [d1, "codex", 10, t],
    [d2, "codex", 20, t],
    [d1, "codex", 6, t2],
    [d1, "cursor", 8, t],
    [d2, "cursor", 7, t],
    ["revoked", "cursor", 11, t],
    ["revoked", "codex", 200, t],
    ["otherdev", "codex", 99, t],
    [d1, "trae-cn", 500, t],
  ] as const) {
    await db
      .prepare(
        "INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,conversations,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(d === "otherdev" ? other : user, d, src, "gpt-5", at, n, n, 2, t, t)
      .run();
  }
  // Mix devices, clusters and revocations across storage formats.
  await db.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE device_id IN (?, 'revoked')")
    .bind(d2).run();
  await db
    .prepare(
      "INSERT INTO tokentracker_account_session_states VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(user, "trae-cn", "session", "gpt-5", t, 3, 0, 0, 0, 0, 3, t, t)
    .run();
});

it("groups account observations once across devices, filters revocations and folds the repeated DST hour", async () => {
  const rows = await accountUsage(
    db,
    user,
    null,
    "2026-11-01",
    "2026-11-01",
    "hour",
    reportClock("America/New_York", null),
  );
  expect(rows.map((r) => [r.bucket, r.source, r.total_tokens])).toEqual([
    ["2026-11-01T01:00:00", "codex", 26],
    ["2026-11-01T01:00:00", "cursor", 11],
    ["2026-11-01T01:00:00", "trae-cn", 3],
  ]);
  const selected = await accountUsage(
    db,
    user,
    d1,
    "2026-11-01",
    "2026-11-01",
    "day",
    reportClock(null, null),
  );
  expect(selected.map((r) => r.total_tokens)).toEqual([16, 11, 3]);
});

it("only separates verified usage from the cutover, leaving shared history and Cursor deduplicated", async () => {
  const totals = async (id: string | null, evidence = true) => {
    const rows = await accountUsage(db, user, id, "2026-11-01", "2026-11-01", "day",
      reportClock(null, null), false, evidence);
    return Object.fromEntries(rows.map(row => [row.source, row.total_tokens]));
  };
  const changeBoundary = async (at: string | null) => {
    await db.batch([
      db.prepare("UPDATE tokentracker_device_machine SET usage_separate_from=? WHERE device_id=?").bind(at, d2),
      ...rebuildReportDayStatements(db, "2026-11-01"),
    ]);
    const rows = await db.prepare(`SELECT source,sum(total_tokens) AS tokens
      FROM tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=? AND day='2026-11-01'
      GROUP BY source`).bind(user).all<{ source: string; tokens: number }>();
    return Object.fromEntries(rows.results.map(row => [row.source, row.tokens]));
  };

  const old = { codex: 20 + 6, cursor: 11, "trae-cn": 3 };
  const split = { ...old, codex: 10 + 20 + 6 };
  try {
    // Both devices reported the same model at t. The boundary is inclusive.
    expect(await changeBoundary(t2)).toEqual(old);
    expect(await totals(null)).toEqual(old);
    expect(await changeBoundary(t)).toEqual(split);
    expect(await totals(null)).toEqual(split);
    expect(await totals(null, false)).toEqual(split);
    expect((await totals(d1)).codex).toBe(16);
    expect((await totals(d2)).codex).toBe(20);
    await expect(changeBoundary("2026-11-01T05:31:00.000000Z")).rejects.toThrow(/CHECK/i);
    expect(await totals(null)).toEqual(split);
  } finally {
    await changeBoundary(null);
  }
  expect(await totals(null)).toEqual(old);
});

it("keeps the source pricing table and matching rules in parity", () => {
  const marker = (s: string) =>
    s
      .slice(
        s.indexOf("const MODEL_PRICING:"),
        s.indexOf("interface HourlyRow") > 0
          ? s.indexOf("interface HourlyRow")
          : s.indexOf("export function computeRowCost"),
      )
      .trim();
  expect(marker(workerPricing)).toBe(marker(legacyPricing));
  const fable={bucket:"",source:"codex",model:"claude-fable-5-2",input_tokens:1_000_000,pricing_tier:"peak"} as Parameters<typeof computeRowCost>[0];
  expect(computeRowCost(fable)).toBe(8);
  expect(publicRowCost(fable)).toBe(10);
  expect(
    computeRowCost({
      source: "lmstudio",
      model: "gpt-5",
      input_tokens: 1000,
    } as Parameters<typeof computeRowCost>[0]),
  ).toBe(0);
});

it("prices iFlytek Spark-X2.6 series across Worker account and public pricing", () => {
  const row = (model: string, source = "acode") =>
    ({
      bucket: "",
      source,
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      reasoning_output_tokens: 500_000,
    }) as Parameters<typeof computeRowCost>[0];

  for (const model of ["spark-x2.6", "Spark-X2.6"]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(0.77, 9);
    expect(publicRowCost(row(model)), model).toBeCloseTo(0.77, 9);
    expect(getUsageModelPricing(model, "acode").status, model).toBe("priced");
  }
  for (const model of ["spark-x2.6-4b", "spark-x2.6-1.7b"]) {
    expect(computeRowCost(row(model)), model).toBe(0);
    expect(publicRowCost(row(model)), model).toBe(0);
    expect(getUsageModelPricing(model, "acode").status, model).toBe("free");
  }
  expect(computeRowCost(row("spark-x2.6", "cursor"))).toBe(0);
  expect(publicRowCost(row("spark-x2.6", "cursor"))).toBe(0);
  expect(getUsageModelPricing("spark-x2.6", "cursor").status).toBe("unpriced");
});

it("prices BuildItOmi Arka across Worker account and public pricing", () => {
  const row = (model: string) =>
    ({
      bucket: "",
      source: "claude",
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      reasoning_output_tokens: 0,
    }) as Parameters<typeof computeRowCost>[0];

  for (const model of ["arka-1.3-max", "arka-1.2-max", "arka", "ARKA-1.3-MAX", "openai/arka-1.3-max", "builditomi/arka-1.2-max", "openrouter/builditomi/arka", "Arka 1.3 Max", "Arka 1.2 Max", "Arka 1.2", "arka-1.3-max-high", "arka-1.2-max-max", "openai/arka-1-3-max", "arka-1-2-max", "Arka\t1.3 Max", "arka-1.1", "Arka 1.1"]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(0.7, 9);
    expect(publicRowCost(row(model)), model).toBeCloseTo(0.7, 9);
    expect(getUsageModelPricing(model, "claude").status, model).toBe("priced");
  }
  for (const model of ["arka-1.4-max", "arka-1.3", "arka-1.3-max-fast", "arka-1.3-max-preview", "arka-1.3-max-free", "arka-1.2-max:free", "arka-free", "arka-1.3-max-batch", "arka-1.3-max-flex", "cline-free/arka-1.3-max", "cline-pass/arka", "local/arka-1.3-max", "unpriced/arka-1.2-max", "lmstudio/arka", "cline-pass-openai/arka-1.3-max", "cline-free-openai/arka-1.2-max", "(Free) openai/arka-1.3-max", "openai (Free) /arka-1.2-max", "gateway.cline-pass/arka", "gateway.cline-free/arka-1.3-max"]) {
    expect(computeRowCost(row(model)), model).toBe(0);
    expect(publicRowCost(row(model)), model).toBe(0);
  }
});

it("prices Grok 5 Beta and Grok 5 Beta 576k across Worker account and public pricing", () => {
  const row = (model: string, source = "grok") =>
    ({
      bucket: "",
      source,
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      reasoning_output_tokens: 0,
    }) as Parameters<typeof computeRowCost>[0];

  for (const model of [
    "grok-5-beta",
    "xai/grok-5-beta",
    "Grok 5 Beta",
    "grok-5-beta-low",
    "grok-5-beta-medium",
    "grok-5-beta-high",
    "grok-5-beta-max",
    "grok-5-beta-thinking",
  ]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(4.1, 9);
    expect(publicRowCost(row(model)), model).toBeCloseTo(4.1, 9);
    expect(getUsageModelPricing(model, "grok").status, model).toBe("priced");
  }

  for (const model of [
    "grok-5-beta-576k",
    "xai/grok-5-beta-576k",
    "Grok 5 Beta 576k",
    "grok-5-beta-576k-low",
    "grok-5-beta-576k-medium",
    "grok-5-beta-576k-high",
    "grok-5-beta-576k-max",
    "grok-5-beta-576k-thinking",
  ]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(8.2, 9);
    expect(publicRowCost(row(model)), model).toBeCloseTo(8.2, 9);
    expect(getUsageModelPricing(model, "grok").status, model).toBe("priced");
  }

  for (const blocked of [
    "grok-5-beta-fast",
    "grok-5-betamax",
    "grok-5-beta-576k-preview",
    "grok-5-beta-free",
    "grok-5-beta-free-high",
    "grok-5-beta-576k-free-thinking",
    "grok-5-beta-batch",
    "cline-free/grok-5-beta",
  ]) {
    expect(computeRowCost(row(blocked)), blocked).toBe(0);
    expect(publicRowCost(row(blocked)), blocked).toBe(0);
  }
});

it("prices Meituan LongCat-2.5 and Tencent Hy4.1 flash across Worker account and public pricing", () => {
  const row = (model: string, source: string) =>
    ({
      bucket: "",
      source,
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      reasoning_output_tokens: 0,
    }) as Parameters<typeof computeRowCost>[0];

  for (const model of ["longcat-2.5", "LongCat-2.5", "meituan/longcat-2.5"]) {
    expect(computeRowCost(row(model, "zcode")), model).toBeCloseTo(1.806, 9);
    expect(publicRowCost(row(model, "zcode")), model).toBeCloseTo(1.806, 9);
    expect(getUsageModelPricing(model, "zcode").status, model).toBe("priced");
  }
  expect(computeRowCost(row("longcat-2.0", "zcode"))).toBeCloseTo(1.67256, 9);
  expect(publicRowCost(row("longcat-2.0", "zcode"))).toBeCloseTo(1.67256, 9);

  for (const model of ["hy4-flash", "hy4-flash-agent", "HY4-FLASH", "tencent/hy4-flash"]) {
    expect(computeRowCost(row(model, "workbuddy")), model).toBeCloseTo(0.41878, 9);
    expect(publicRowCost(row(model, "workbuddy")), model).toBeCloseTo(0.41878, 9);
    expect(getUsageModelPricing(model, "workbuddy").status, model).toBe("priced");
  }
  expect(computeRowCost(row("hy4-preview", "workbuddy"))).toBeCloseTo(4.208, 9);
  expect(publicRowCost(row("hy4-preview", "workbuddy"))).toBeCloseTo(4.208, 9);
});


it("prices Antigravity serving-arm variants and source-scoped gpt-oss-120b across Worker account and public pricing", () => {
  const row = (model: string, source = "antigravity") =>
    ({
      bucket: "",
      source,
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
    }) as Parameters<typeof computeRowCost>[0];
  for (const [model, expected] of [
    ["gemini-4-neon-control", 18.15],
    ["gemini-4-neon-tiered", 18.15],
    ["gemini-4-neon-control-xhigh", 18.15],
    ["gemini-4-neon-xhigh-control", 18.15],
    ["gemini-4-carbon-control", 12.1],
    ["gemini-4-hydrogen-tiered", 9.075],
    ["gemini-helium", 9.075],
    ["gemini-helium-control", 9.075],
    ["gemini-helium-tiered", 9.075],
    ["gemini-helium-control-xhigh", 9.075],
    ["gemini-helium-xhigh-control", 9.075],
  ] as const) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(expected, 9);
    expect(publicRowCost(row(model)), model).toBeCloseTo(expected, 9);
    expect(getUsageModelPricing(model, "antigravity").status, model).toBe("priced");
  }
  for (const model of ["gemini-3.8-flash-control", "gemini-3.8-flash-tiered"]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(4.575, 9);
    // Public leaderboard/profile intentionally omits gemini-3.6/3.7/3.8-flash
    // and routes gemini-3.* to gemini-3-flash-preview ($0.5/$3/$0.05).
    expect(publicRowCost(row(model)), model).toBeCloseTo(3.55, 9);
  }
  expect(computeRowCost(row("gpt-oss-120b", "antigravity"))).toBeCloseTo(12.5, 9);
  expect(publicRowCost(row("gpt-oss-120b", "antigravity"))).toBeCloseTo(12.5, 9);
  expect(computeRowCost(row("gemini-gpt-oss-120b", "antigravity"))).toBeCloseTo(12.5, 9);
  expect(publicRowCost(row("gemini-gpt-oss-120b", "antigravity"))).toBeCloseTo(12.5, 9);
  expect(computeRowCost(row("gpt-oss-120b", "openrouter"))).toBe(0);
  expect(publicRowCost(row("gpt-oss-120b", "openrouter"))).toBe(0);
  for (const [model, source] of [
    ["gemini-4-neon-control-control", "antigravity"],
    ["gemini-4-neon-tiered-control", "antigravity"],
    ["gemini-4-neon-lite", "antigravity"],
    ["gemini-4-neon-cyber", "antigravity"],
    ["gemini-4-neon-batch", "antigravity"],
    ["gemini-4-neon-flex", "antigravity"],
    ["gemini-4-neon-priority", "antigravity"],
    ["gemini-4-neon-control-free", "antigravity"],
    ["gpt-oss-120b-free", "antigravity"],
    ["cline-free/gemini-4-neon-control", "cline"],
    ["gemini-helium-lite", "antigravity"],
    ["gemini-helium-batch", "antigravity"],
    ["gemini-helium-flex", "antigravity"],
    ["gemini-helium-priority", "antigravity"],
    ["gemini-helium-control-control", "antigravity"],
    ["gemini-helium-control-free", "antigravity"],
    ["cline-free/gemini-helium-control", "cline"],
    ["cline-pass/gemini-3.8-flash-control", "cline"],
  ] as const) {
    expect(computeRowCost(row(model, source)), model).toBe(0);
    expect(publicRowCost(row(model, source)), model).toBe(0);
  }
  for (const model of ["gemini-3.8-flash-n", "gemini-3.8-flash-control-control"]) {
    expect(computeRowCost(row(model)), model).toBe(0);
    expect(getUsageModelPricing(model, "antigravity").status, model).toBe("unpriced");
  }
});

it("prices official GPT-6.3 Astra rates with strict aliases in Worker account and public pricing", () => {
  const row = (model: string, source = "codex") =>
    ({
      bucket: "",
      source,
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    }) as Parameters<typeof computeRowCost>[0];
  // Standard short-context 8 + 0.4 + 10 + 40 per MTok.
  for (const model of [
    "gpt-6.3-astra",
    "gpt-6-3-astra",
    "openai/gpt-6.3-astra",
    "codex/gpt-6.3-astra",
    "aihub-s108/gpt-6.3-astra",
    "bitwiseplus/gpt-6.3-astra",
    "gpt-6.3-astra-high",
    "gpt-6.3-astra-xhigh-fast",
  ]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(58.4, 9);
    expect(publicRowCost(row(model)), model).toBeCloseTo(58.4, 9);
    expect(getUsageModelPricing(model, "codex").status, model).toBe("priced");
  }
  for (const model of ["gpt-6.3-astra-healthcare", "codex/gpt-6.3-astra-healthcare", "gpt-6-3-astra-healthcare-high"]) {
    expect(computeRowCost(row(model)), model).toBeCloseTo(58.4, 9);
    // Public leaderboard/profile keeps Healthcare configurations unpriced, as for GPT-6.2.
    expect(publicRowCost(row(model)), model).toBe(0);
  }
  for (const model of [
    "gpt-6.3",
    "gpt-6.3-sol",
    "gpt-6.3-astra-pro",
    "gpt-6.3-astra-effort",
    "gpt-6.3-astra-effort-max",
    "gpt-6.3-astra-latest",
    "gpt-6.3-astra-2026-12-11",
    "gpt-6.3-astra-batch",
  ]) {
    expect(computeRowCost(row(model)), model).toBe(0);
    expect(publicRowCost(row(model)), model).toBe(0);
  }
  expect(computeRowCost(row("gpt-6.2-astra"))).toBeCloseTo(58.4, 9);
});

it("returns daily rows and the matching rolling summary from one authorized D1 batch", async () => {
  for (const range of [
    "from=2026-11-01&to=2026-11-01&tz=America%2FNew_York",
    "from=2026-10-28&to=2026-11-04&device_id=" + d1,
    "from=2026-10-28&to=2026-11-01&tz=America%2FNew_York",
    "from=2026-10-29&to=2026-10-29&tz=Asia%2FSingapore",
    "from=2026-11-01&to=" + new Date().toISOString().slice(0, 10),
  ]) {
    let batches = 0, reads = 0;
    const counted = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        batches++;
        const result = await db.batch(statements);
        reads += result.reduce((n, r) => n + r.meta.rows_read, 0);
        return result;
      },
    } as D1Database;
    const report = async (kind: string, extra = "") => {
      const request = new Request("https://x/?" + range + extra);
      const res = await accountReport(request, counted, user, kind, allowed);
      expect(res.status).toBe(200);
      return res.json<Record<string, unknown>>();
    };
    const daily = await report("daily");
    expect(daily).not.toHaveProperty("summary");
    batches = reads = 0;
    const summary = await report("summary");
    const before = reads;
    batches = reads = 0;
    const pair = await report("daily", "&include_summary=1");
    expect(pair).toEqual({ ...daily, summary });
    expect(batches).toBe(1);
    expect(reads).toBe(before);
    const last = new URL("https://x/?" + range);
    last.searchParams.set("from", last.searchParams.get("to")!);
    const today = await accountReport(new Request(last), counted, user, "summary", allowed);
    expect(today.status).toBe(200);
    batches = reads = 0;
    const trend = await report("daily", "&include_summary=last_day");
    expect(trend).toEqual({ ...daily, summary: await today.json() });
    expect(batches).toBe(1);
    expect(reads).toBe(before);
  }
  const denied = await accountReport(new Request("https://x/?include_summary=1"),
    db, user, "daily", { ...allowed, can_read_cloud: false });
  expect(denied.status).toBe(402);
  expect(await denied.json()).not.toHaveProperty("summary");
});

it("serves all account usage representations and enforces older history and membership", async () => {
  const p =
    "?from=2026-11-01&to=2026-11-01&day=2026-11-01&weeks=1&tz=America%2FNew_York";
  for (const kind of [
    "hourly",
    "daily",
    "monthly",
    "summary",
    "model-breakdown",
    "heatmap",
    "devices",
  ]) {
    const res = await accountReport(
      new Request("https://x/" + p),
      db,
      user,
      kind,
      allowed,
    );
    expect(res.status, kind).toBe(200);
    const b = (await res.json()) as any;
    if (["hourly", "daily", "monthly"].includes(kind))
      expect(b.data[0].total_tokens).toBe(40);
    if (kind === "summary") expect(b.totals.total_tokens).toBe(40);
    if (kind === "model-breakdown")
      expect(b.sources.map((s: any) => s.totals.total_tokens)).toEqual([
        26, 11, 3,
      ]);
    if (kind === "heatmap") expect(b.active_days).toBe(1);
    if (kind === "devices")
      expect(b.account_sources).toEqual([
        { source: "cursor", total_tokens: 11 },
        { source: "trae-cn", total_tokens: 3 },
      ]);
  }
  const bad = await accountReport(
    new Request("https://x/?day=2020-01-01"),
    db,
    user,
    "hourly",
    { ...allowed, phase: "active" },
  );
  expect(bad.status).toBe(400);
  expect(
    (
      await accountReport(new Request("https://x/"), db, user, "daily", {
        ...allowed,
        can_read_cloud: false,
      })
    ).status,
  ).toBe(402);
});

it("builds one year from authorized daily usage and a date-free clock distribution", async () => {
  const read = async (kind: string, query: string) => {
    const req = new Request("https://x/?tz_offset_minutes=480&" + query);
    const response = await accountReport(req, db, user, kind, allowed);
    expect(response.status).toBe(200);
    return await response.json() as any;
  };
  const range = "from=2026-01-01&to=2026-12-31";
  const wrapped = await read("wrapped", "year=2026&day=2026-01-01&from=2026-01-01&to=2026-01-01");
  const hourly = Array(24).fill(0);
  // At 13:30 the two uploads from the same machine count once, Cursor
  // contributes its account maximum, and TRAE contributes its session.
  hourly[13] = 20 + 11 + 3;
  hourly[14] = 6;
  expect(wrapped).toEqual({
    ...await read("devices", range),
    year: 2026,
    daily: (await read("daily", range)).data,
    sources: (await read("model-breakdown", range)).sources,
    hourly,
  });
  expect(wrapped.daily[0]).toMatchObject({ day: "2026-11-01", total_tokens: 40, conversation_count: 7 });
  expect(wrapped.devices.map((d: { id: string }) => d.id).sort()).toEqual([d1, d2]);
  const dst = await read("wrapped", "year=2026&tz=America%2FNew_York");
  expect(dst.hourly[1]).toBe(40);
});

it("keeps the two local year boundaries consistent for every Wrapped dimension", async () => {
  const samples = [
    ["2023-12-31T15:30:00.000000Z", 1],
    ["2023-12-31T16:00:00.000000Z", 2],
    ["2024-12-31T15:30:00.000000Z", 4],
    ["2024-12-31T16:00:00.000000Z", 8],
  ] as const;
  await db.batch(samples.map(([at, count]) => db.prepare(
    "INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,created_at,updated_at) VALUES (?,?,'codex','wrapped-fixture',?,?,?,?,?)",
  ).bind(user, d1, at, count, count, at, at)));
  try {
    const req = new Request("https://x/?year=2024&tz_offset_minutes=480");
    const result = await accountReport(req, db, user, "wrapped", allowed);
    expect(await result.json()).toMatchObject({
      year: 2024, from: "2024-01-01", to: "2024-12-31",
      daily: [{ day: "2024-01-01", total_tokens: 2 }, { day: "2024-12-31", total_tokens: 4 }],
      sources: [{ source: "codex", totals: { total_tokens: 6 } }],
      hourly: [2, ...Array(22).fill(0), 4],
      devices: [{ id: d1, total_tokens: 6 }, { id: d2, total_tokens: 0 }],
      account_sources: [],
    });
  } finally {
    await db.prepare("DELETE FROM tokentracker_hourly WHERE user_id=? AND model='wrapped-fixture'").bind(user).run();
  }
});

it("applies the account history window to the whole Wrapped response", async () => {
  const read = (query: string) => accountReport(new Request("https://x/?" + query), db, user,
    "wrapped", { ...allowed, phase: "active" });
  for (const query of ["", "year=2026&year=2024", "year=2026-02", "year=0", "year=2026&tz_offset_minutes=525600"]) {
    expect((await read(query)).status).toBe(400);
  }
  const year = new Date().getUTCFullYear() - 2;
  const expired = await read("year=" + (year - 1));
  expect(expired.status).toBe(400);
  const { code, available_from } = await expired.json<{code: string; available_from: string}>();
  expect(code).toBe("cloud_history_window_exceeded");
  const clipped = await read("year=" + year);
  expect(clipped.status).toBe(200);
  expect(await clipped.json()).toMatchObject({ year, from: available_from, to: year + "-12-31" });
});

it("rejects anonymous private report access, enforces the profile's separate owner-only badge view, and fails closed without the public blocklist", async () => {
  for (const kind of ["account-summary", "account-skills", "account-wrapped"])
    expect(
      (
        await dispatchReports(
          new Request("https://x/tokentracker-" + kind),
          env,
        )
      )?.status,
    ).toBe(401);
  expect(
    (
      await dispatchReports(
        new Request("https://x/tokentracker-leaderboard"),
        env,
      )
    )?.status,
  ).toBe(503);
  expect(
    (
      await profileReport(
        new Request("https://x/?user_id=" + user + "&view=badges"),
        db,
        null,
        new Set(),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await profileReport(
        new Request("https://x/?user_id=" + user),
        db,
        null,
        new Set(),
      )
    ).status,
  ).toBe(404);
});

const publicEnv = { DB: db, LEADERBOARD_BLOCKED_USER_IDS: "" };
it("limits the signed GitHub monitor identity to one protected read on main", async () => {
  const signing = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(signing.publicKey), alg: "RS256", kid: "fixture", use: "sig" };
  const issuer = "https://token.actions.githubusercontent.com";
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    expect(String(target)).toBe(issuer + "/.well-known/jwks");
    expect(init?.redirect).toBe("manual");
    return Response.json({ keys: [jwk] });
  });
  const now = Math.floor(Date.now() / 1000);
  const repo = "xiufengsun/TokenTracker";
  const token = (patch: Record<string, unknown> = {}) => new SignJWT({
    iss: issuer, aud: "https://api.tokentracker.cc/maintenance",
    sub: `repo:${repo}:environment:cloudflare-monitor`, exp: now + 300, iat: now,
    repository: repo, repository_id: "1201960789", repository_owner_id: "10932671",
    workflow_ref: repo + "/.github/workflows/leaderboard-freshness.yml@refs/heads/main",
    environment: "cloudflare-monitor", runner_environment: "github-hosted",
    ref: "refs/heads/main", ref_type: "branch", event_name: "schedule", ...patch,
  }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(signing.privateKey);
  const call = (identity: string, method = "GET", path = "leaderboard-refresh?maintenance=1") =>
    dispatchReports(new Request("https://x/functions/tokentracker-" + path, {
      method, headers: { "x-tt-maintenance-identity": identity },
    }), publicEnv);
  try {
    const valid = await token();
    expect((await call(valid))?.status).toBe(200);
    expect((await call(await token({
      sub: "repo:xiufengsun@10932671/TokenTracker@1201960789:environment:cloudflare-monitor",
      event_name: "workflow_dispatch",
    })))?.status).toBe(200);
    expect((await call(valid, "POST"))?.status).toBe(401);
    expect((await call(valid, "GET", "user-badges-refresh?status=1"))?.status).toBe(401);
    for (const patch of [
      { iss: "https://example.invalid" }, { aud: "another-service" }, { sub: "repo:fork" },
      { iat: now - 390 }, { exp: now - 60 }, { exp: undefined }, { repository_id: "1" },
      { repository_owner_id: "2" }, { repository: "someone/TokenTracker" },
      { environment: "preview" }, { ref: "refs/heads/dev" }, { ref_type: "tag" },
      { workflow_ref: repo + "/.github/workflows/other.yml@refs/heads/main" },
      { runner_environment: "self-hosted" }, { event_name: "pull_request_target" },
    ]) expect((await call(await token(patch)))?.status).toBe(401);
    const [header, payload, signature] = valid.split(".");
    expect((await call([header, payload, signature.slice(2)].join(".")))?.status).toBe(401);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});

it("keeps operational receipts private and limits the maintenance probe", async () => {
  const url = "https://x/functions/tokentracker-leaderboard-refresh?maintenance=1";
  const auth = { ...publicEnv, LEADERBOARD_REFRESH_SECRET: "test-only" };
  for (const supplied of ["", "mismatch", "test-only"]) {
    const r = await dispatchReports(new Request(url, {
      headers: { "x-refresh-secret": supplied },
    }), auth);
    if (supplied !== "test-only") {
      expect(r?.status).toBe(401);
      continue;
    }
    expect(r?.status).toBe(200);
    expect(r?.headers.get("cache-control")).toContain("no-store");
    const status = await r!.json() as any;
    expect(status.version).toBe(1);
    expect(status.page.scanned).toBeLessThanOrEqual(160);
    expect(status.daily.length).toBeLessThanOrEqual(7);
    expect(status.reports.pending_capped).toBeLessThanOrEqual(257);
    expect(JSON.stringify(status)).not.toContain(user);
    expect(JSON.stringify(status)).not.toContain("device_id");
  }
});

async function account(id: string) {
  await db.prepare("INSERT INTO tt_auth_accounts(id,email,email_verified,created_at) VALUES (?,?,1,?)")
    .bind(id, id + "@example.invalid", t).run();
}

function post(body: object) {
  return new Request("https://x/", { method: "POST", body: JSON.stringify(body) });
}

async function publish(id: string, enabled: boolean, anonymous = false) {
  const response = await visibility(
    post({ enabled, anonymous, display_name: "Test Account A" }), db, id,
  );
  expect(response.status).toBe(200);
}

async function publicRead(name: string, id = user) {
  const url = "https://x/tokentracker-" + name + "?period=total&user_id=" + id;
  return (await dispatchReports(new Request(url), publicEnv))!;
}

it("honors withdrawal immediately and after refreshing the public leaderboard", async () => {
  await publish(other, false);
  await publish(user, true);
  await refreshRanking(publicEnv, "total", true);
  const before = await (await publicRead("leaderboard")).json();
  expect(before).toMatchObject({ total_entries: 1, me: { user_id: user, total_tokens: 40, rank: 1 } });
  for (const name of ["leaderboard-profile", "badge-svg", "embed-svg", "profile-likes"]) {
    const response = await publicRead(name);
    expect(response.status, name).toBe(200);
    expect(response.headers.get("Cache-Control"), name).toContain("no-store");
  }
  await publish(user, false);
  expect(await (await visibility(new Request("https://x/"), db, user)).json()).toMatchObject({ enabled: false });
  for (const phase of ["before", "after"]) {
    if (phase === "after") await refreshRanking(publicEnv, "total", true);
    const page = await (await publicRead("leaderboard")).json();
    expect(page, phase).toMatchObject({ entries: [], me: null, total_entries: 0, total_pages: 0 });
    for (const name of ["leaderboard-profile", "badge-svg", "embed-svg", "profile-likes"]) {
      const response = await publicRead(name);
      expect(response.status, phase + " " + name).toBe(name.endsWith("svg") ? 403 : 404);
      expect(response.headers.get("Cache-Control"), name).toContain("no-store");
      expect(await response.text()).not.toContain("Test Account A");
    }
  }
  const owner = await profileReport(new Request("https://x/?period=total&user_id=" + user), db, user, new Set());
  expect(await owner.json()).toMatchObject({ totals: { total_tokens: 40 }, user: { rank: null } });
  const row = await db.prepare("SELECT * FROM tokentracker_leaderboard_snapshots WHERE user_id=?").bind(user).first();
  expect(row).toMatchObject({ is_public: 0, display_name: null, avatar_url: null, github_url: null });
});

it("anonymizes the live row without retaining a lookup key and rejects hidden likes atomically", async () => {
  const vote = (data: object, caller: string | null = other) =>
    likes(post({ target_user_id: user, ...data }), db, caller, new Set());
  await publish(other, false);
  await publish(user, true);
  await refreshRanking(publicEnv, "total", true);
  await db.prepare(`UPDATE tokentracker_leaderboard_snapshots
    SET avatar_url='https://example.invalid/avatar', github_url='https://github.com/stale' WHERE user_id=?`).bind(user).run();
  expect(await (await vote({ action: "like" })).json()).toEqual({ count: 1, liked: true });
  for (const enabled of [true, false]) {
    await publish(user, enabled, true);
    const page = await publicRead("leaderboard");
    const data = await page.json();
    expect(data).toMatchObject({ me: null, total_entries: enabled ? 1 : 0 });
    if (enabled) {
      expect(data).toMatchObject({ entries: [{
        user_id: null, is_public: true, is_anonymous: true, is_me: false,
        display_name: "Anonymous", github_url: null, avatar_url: null, badges: [],
        badge_count: 0, pro_active: false, rank: 1, total_tokens: 40,
      }] });
      expect(JSON.stringify(data)).not.toContain(user);
    }
    for (const name of ["leaderboard-profile", "profile-likes", "badge-svg", "embed-svg"])
      expect((await publicRead(name)).status, name).toBe(name.endsWith("svg") ? 403 : 404);
    for (const body of [{ action: "like" }, { action: "unlike" }, { delta: 1 }, { delta: -1 }]) {
      expect((await vote(body)).status).toBe(404);
      expect(await db.prepare("SELECT count(*) AS n FROM tokentracker_profile_likes WHERE target_user_id=?")
        .bind(user).first<number>("n")).toBe(1);
    }
  }
  await publish(user, true);
  expect(await (await vote({ action: "unlike" })).json()).toEqual({ count: 0, liked: false });
  expect(await (await vote({ action: "like", anon_id: other }, null)).json()).toEqual({ count: 1, liked: true });
  expect(await (await vote({ action: "like", anon_id: other })).json()).toEqual({ count: 1, liked: true });
  expect(await (await vote({ delta: 1 }, null)).json()).toEqual({ count: 2, liked: false });
  expect(await (await vote({ delta: -1 }, null)).json()).toEqual({ count: 1, liked: false });
});

it("filters before pagination and computes the same live rank for highlight, profile and SVG", async () => {
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  const [unset, first, blocked, anonymous, withdrawn, last] = ids;
  const { from_day, to_day } = await snapshotBounds(db, "week");
  for (const [i, id] of ids.entries()) {
    await account(id);
    if (id !== unset) await publish(id, id !== withdrawn, id === anonymous);
    await db.prepare(`INSERT INTO tokentracker_leaderboard_snapshots
      (user_id,period,from_day,to_day,rank,total_tokens,is_public,display_name,generated_at)
      VALUES (?,'week',?,?,?,?,1,'stale name',?)`).bind(id, from_day, to_day, i + 1, 600 - i, t).run();
  }
  const settings = { ...publicEnv, LEADERBOARD_BLOCKED_USER_IDS: blocked.toUpperCase() };
  const get = async (name: string, id: string, params = "") => (await dispatchReports(
    new Request(`https://x/tokentracker-${name}?period=week&user_id=${id}${params}`), settings,
  ))!;
  const board = (id: string, offset = 0) =>
    get("leaderboard", id, "&limit=2&offset=" + offset).then(response => response.json());
  const publicPage = await dispatchReports(new Request("https://x/tokentracker-leaderboard?period=week"), settings);
  expect(await publicPage!.json()).toMatchObject({
    entries: [{ user_id: first }, { user_id: null }, { user_id: last }],
    total_entries: 3, me: null,
  });
  expect(await board(last)).toMatchObject({
    entries: [{ rank: 1, user_id: first }, { rank: 2, user_id: null }],
    total_entries: 3, total_pages: 2, me: { rank: 3, user_id: last },
  });
  expect(await board(last, 2)).toMatchObject({ entries: [{ rank: 3, user_id: last, is_me: true }] });
  for (const id of [unset, blocked, anonymous, withdrawn]) {
    expect(await board(id)).toMatchObject({ me: null });
    expect((await get("leaderboard-profile", id)).status).toBe(404);
    expect((await get("profile-likes", id)).status).toBe(404);
    for (const name of ["badge-svg", "embed-svg"])
      expect((await get(name, id)).status).toBe(id === blocked ? 404 : 403);
  }
  expect(await (await get("leaderboard-profile", last)).json()).toMatchObject({ user: { rank: 3 } });
  expect(await (await get("badge-svg", last, "&metric=rank")).text()).toContain("#3");
  await publish(first, false);
  expect(await board(last)).toMatchObject({ total_entries: 2, total_pages: 1, me: { rank: 2 } });
  expect(await (await get("badge-svg", last, "&metric=rank")).text()).toContain("#2");
});

it("reads identity updates from settings, never a stale snapshot or the account email", async () => {
  await publish(user, true);
  await refreshRanking(publicEnv, "total", true);
  expect((await visibility(post({ enabled: "false" }), db, user)).status).toBe(400);
  await visibility(post({ display_name: "Updated", github_url: "new-name", show_github_url: true }), db, user);
  const current = { display_name: "Updated", github_url: "https://github.com/new-name", avatar_url: null };
  expect(await (await publicRead("leaderboard")).json()).toMatchObject({ me: current });
  expect(await (await publicRead("leaderboard-profile")).json()).toMatchObject({ user: current });
  expect(await (await publicRead("embed-svg")).text()).toContain("Updated");
  for (const name of ["", "name@example.invalid"]) {
    await visibility(post({ display_name: name, show_github_url: false }), db, user);
    const hidden = { display_name: "TokenTracker User", github_url: null };
    expect(await (await publicRead("leaderboard")).json()).toMatchObject({ me: hidden });
    expect(await (await publicRead("leaderboard-profile")).json()).toMatchObject({ user: hidden });
  }
});

it("materializes D1-backed ranking, community and achievements with complete UTC day series", async () => {
  for (const id of [user, other]) {
    await publish(id, true);
  }
  const settings = { DB: db, LEADERBOARD_BLOCKED_USER_IDS: "" };
  const result = await refreshRanking(settings, "total", true);
  expect(result.upserted).toBe(2);
  const res = await dispatchReports(
    new Request(
      "https://x/tokentracker-leaderboard?period=total&user_id=" + user,
    ),
    settings,
  );
  const rank = (await res!.json()) as any;
  expect(rank.entries.map((r: any) => r.total_tokens)).toEqual([99, 40]);
  expect(rank.me.total_tokens).toBe(40);
  const detailed = await dispatchReports(
    new Request("https://x/tokentracker-leaderboard?period=total&tools=1&user_id=" + user), settings,
  );
  expect(await detailed!.json()).toMatchObject({
    tools: [
      { source: "codex", tokens: 125, users: 2 },
      { source: "cursor", tokens: 11, users: 1 },
      { source: "trae-cn", tokens: 3, users: 1 },
    ],
    me: { other_tokens: 3, tool_tokens: { codex: 26, cursor: 11, "trae-cn": 3 } },
  });
  await refreshAchievements(db);
  const profile = await profileReport(
    new Request("https://x/?view=badges&user_id=" + user),
    db,
    user,
    new Set(),
  );
  const badges = (await profile.json()) as any;
  expect(badges.badges.find((b: any) => b.id === "podium")).toMatchObject({
    tier: 4,
    metric_value: 2,
    serials: { diamond: 2 },
  });
  const full = await profileReport(
    new Request("https://x/?period=total&user_id=" + user),
    db,
    null,
    new Set(),
  );
  expect(full.status).toBe(200);
  expect(((await full.json()) as any).totals.total_tokens).toBe(40);
  await refreshCommunity(db);
  const snapshot = JSON.parse(
    (await db
      .prepare("SELECT payload FROM community_snapshot")
      .first<string>("payload"))!,
  );
  expect(snapshot.total_tokens).toBe(139);
  expect(snapshot.daily_growth.length).toBe(30);
  expect(snapshot.top_models[0]).toMatchObject({
    name: "gpt-5",
    tokens: 139,
    share: 100,
  });
});


it("counts the latest platform per machine from aggregates and matches the telemetry fallback", async () => {
  const today = new Date().toISOString().slice(0,10);
  await db.prepare(`INSERT INTO tokentracker_telemetry_daily
    VALUES ('sample',date(?1,'-1 day'),'1','darwin','desktop',?1,date(?1,'-1 day')),
           ('sample',?1,'1','linux','desktop',?1,?1)`).bind(today).run();
  try {
    for (const compatible of [1, 0]) {
      await db.prepare("UPDATE community_platform_build SET compatible=?").bind(compatible).run();
      await refreshCommunity(db);
      const payload = await db.prepare("SELECT payload FROM community_snapshot WHERE id='total'").first<string>("payload");
      expect(JSON.parse(payload!).platforms).toEqual([{name:"linux", machines:1,share:100}]);
    }
  } finally {
    await db.prepare("DELETE FROM tokentracker_telemetry_daily WHERE machine_hash='sample'").run();
    await db.prepare("UPDATE community_platform_build SET compatible=1").run();
  }
});

it("invalidates tool totals and public activity immediately on withdrawal", async () => {
  for (const id of [user, other]) await publish(id,true);
  await refreshRanking(publicEnv,"total",true);
  const cached = () => db.prepare("SELECT entries FROM report_board_totals WHERE period='total'").first("entries");
  expect(await cached()).toBe(2);
  const ctx=createExecutionContext();
  const url="https://x/tokentracker-leaderboard-profile?period=total&user_id="+user;
  const seen=await profileReport(new Request(url),db,null,new Set(),ctx);
  expect(seen.status).toBe(200);
  await waitOnExecutionContext(ctx);
  await publish(user,false);
  try {
    expect(await cached()).toBeNull();
    expect(await db.prepare("SELECT token FROM report_profile_generation WHERE user_id=?").bind(user).first()).toBeNull();
    const after=await profileReport(new Request(url),db,null,new Set(),createExecutionContext());
    expect(after.status).toBe(404);
    const board=await dispatchReports(new Request("https://x/tokentracker-leaderboard?period=total&tools=1"),publicEnv);
    expect(await board!.json()).toMatchObject({total_entries:1, tools:[{source:"codex",tokens:99}]});
  } finally {
    await publish(user,true);
  }
});

it("revalidates community ETags and bypasses the public cache for conditional requests", async()=>{
  const req=new Request<unknown,IncomingRequestCfProperties>("https://api.test/functions/tokentracker-community-models");
  const ctx=createExecutionContext();
  const first=await api.fetch!(req,env,ctx);
  expect(first.status).toBe(200);
  const etag=first.headers.get("etag")!;
  expect(etag).toMatch(/^W\/"tt-community-/);
  await waitOnExecutionContext(ctx);
  const conditional=new Request<unknown,IncomingRequestCfProperties>(req.url,{headers:{"If-None-Match":etag}});
  const second=await api.fetch!(conditional,env,createExecutionContext());
  expect(second.status).toBe(304);
  expect(second.headers.get("Server-Timing")).toContain("bypass");
  expect(await second.text()).toBe("");
});

it("queues only privileged legacy refreshes and acknowledges the pending run", async()=>{
  const secret=crypto.randomUUID();
  const request=(valid:boolean)=>dispatchReports(new Request("https://x/tokentracker-user-badges-refresh", {
    method:"POST",headers:{"x-tokentracker-legacy-hop":"insforge","x-refresh-secret":valid?secret:"wrong"},
  }),{...publicEnv,LEADERBOARD_REFRESH_SECRET:secret});
  expect((await request(false))!.status).toBe(401);
  const result=await request(true);
  expect(result!.status).toBe(202);
  expect(result!.headers.get("Retry-After")).toBe("600");
  expect(await db.prepare("SELECT started_at FROM report_refresh_claim WHERE kind='badges-requested'").first()).toBeTruthy();
  await db.prepare("DELETE FROM report_refresh_claim WHERE kind='badges-requested'").run();
});

it("runs bounded moderation, preserves reviewed flags and rejects stale reconciliation",async()=>{
  const stamp=new Date().toISOString().replace(/Z$/, "000Z");
  await db.prepare("INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(user,d1,"codex","qa-model",stamp,13000000000,stamp,stamp).run();
  const scan=await detectAnomalies(db);
  expect(scan.inserted_excluded).toBe(1);
  expect(scan.breaker_tripped).toBe(false);
  expect(await reconcileQueue(db,"2000-01-01T00:00:00Z")).toBeNull();
  const ts=await db.prepare("SELECT last_queue_changed_at AS ts FROM tokentracker_anticheat_run_state WHERE id=1").first<string>("ts");
  expect((await reconcileQueue(db,ts!))?.ok).toBe(true);
  await db.prepare("UPDATE tokentracker_leaderboard_anomaly_flags SET status='cleared' WHERE user_id=?").bind(user).run();
  expect((await detectAnomalies(db)).inserted_excluded).toBe(0);
  const review=await quarantineAudit(db,new Set([user,other]));
  expect(review).toMatchObject({ok:true,blocked_total:2,blocked_without_flags:1});
  for(let day=1;day<=4;day++) {
    const key="2020-01-0"+day;
    await db.prepare("INSERT INTO tokentracker_leaderboard_snapshots(user_id,period,from_day,to_day,rank,generated_at) VALUES (?,'month','2019-01-01',?,1,?)")
      .bind(user,key,stamp).run();
  }
  expect((await pruneSnapshots(db)).meta.changes).toBe(1);
});

it("checks near-threshold runs with index seeks across hot and archived hours",async()=>{
  const who=crypto.randomUUID(), late=crypto.randomUUID();
  const config=Object.fromEntries((await db.prepare("SELECT key,value FROM tokentracker_anticheat_config").all<{key:string;value:number}>()).results.map(r=>[r.key,r.value]));
  const tokens=config.exclude_peak_soft-1, stamp=new Date().toISOString().replace(/Z$/,"000Z");
  const add=(uid:string,device:string,hour:string,total:number)=>db.prepare(`INSERT INTO tokentracker_hourly
    (user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at) VALUES (?,?,'codex','split-model',?,?,?,?)`)
    .bind(uid,device,hour,total,stamp,stamp).run();
  const hour=(day:number,i:number)=>new Date(Date.UTC(2020,0,day,0,i*30)).toISOString().replace(/Z$/,"000Z");
  const count=Math.max(config.exclude_split_bucket_count,Math.ceil(config.review_day_total/tokens)+1);
  for(let i=0;i<count;i++) { await add(who,"split-a",hour(6,i),tokens); await add(late,"split-b",hour(7,i),tokens); }
  // An older, already archived observation breaks the second account's run.
  await db.prepare("INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(late,"split-c","codex","split-model",hour(7,1),config.exclude_peak_soft+1,"2020-01-08T00:00:00.000000Z","2020-01-08T00:00:00.000000Z").run();
  await db.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE device_id='split-c'").run();
  let plan:string[]=[];
  const observed={prepare:(sql:string)=>{
    const real=db.prepare(sql);
    if(!sql.startsWith("WITH cfg(")) return real;
    return {bind:(...args:unknown[])=>{ plan=[sql,...args as string[]]; return real.bind(...args); }};
  },batch:(q:D1PreparedStatement[])=>db.batch(q)} as unknown as D1Database;
  await detectAnomalies(observed);
  const note=(uid:string)=>db.prepare("SELECT note FROM tokentracker_leaderboard_anomaly_flags WHERE user_id=?").bind(uid).first<string>("note");
  expect(await note(who)).toContain(`${count} consecutive`);
  expect(await note(late)??"").not.toContain(`${count} consecutive`);
  const [sql,...args]=plan;
  const steps=(await db.prepare("EXPLAIN QUERY PLAN "+sql).bind(...args).all<{detail:string}>()).results.map(r=>r.detail);
  expect(steps.filter(d=>/^SCAN (tokentracker_hourly|[ahk])\b/.test(d))).toEqual([]);
  expect(steps.some(d=>d.includes("tokentracker_hourly_user_hour"))).toBe(true);
  await db.batch([who,late].flatMap(uid=>["tokentracker_leaderboard_anomaly_flags","tokentracker_hourly"].map(t=>db.prepare(`DELETE FROM ${t} WHERE user_id=?`).bind(uid))));
  await db.prepare("DELETE FROM hourly_slots WHERE series IN (SELECT id FROM hourly_series WHERE user_id=?)").bind(late).run();
});

it("merges split profiles before publishing new tools and retains compatibility totals", async () => {
  const who = crypto.randomUUID();
  await account(who);
  await publish(who, true);
  await db.prepare("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,?,?)")
    .bind(who, who, "test", t).run();
  for (const source of ["antigravity", "antigravity@secret-team", "pi-anthropic", "claude", "new-tool", "pi-dots", "kilo-code", "kilocode"]) {
    await db.prepare(`INSERT INTO tokentracker_hourly
      (user_id,device_id,source,model,hour_start,total_tokens,input_tokens,created_at,updated_at)
      VALUES(?,?,?,'gpt-5',?,10,10,?,?)`).bind(who, who, source, t, t, t).run();
  }
  await refreshRanking(publicEnv, "total", true);
  const response = await dispatchReports(
    new Request("https://x/tokentracker-leaderboard?period=total&tools=1&agent=antigravity&user_id=" + who),
    publicEnv,
  );
  const result = await response!.json();
  expect(result).toMatchObject({
    me: { total_tokens: 20, all_tokens: 80, claude_tokens: 20, other_tokens: 60,
      tool_tokens: { antigravity: 20, claude: 10, "pi-anthropic": 10, "new-tool": 10, "pi-dots": 10, "kilo-code": 20 } },
    tools: expect.arrayContaining([{ source: "antigravity", users: 1, tokens: 20 }]),
  });
  expect(JSON.stringify(result)).not.toContain("secret-team");
  for (const [query, expected] of [["agent=claude", 20], ["tools=1&agent=claude", 10],
    ["tools=1&agent=pi-anthropic", 10], ["tools=1&agent=pi-dots", 10], ["tools=1&agent=kilo-code", 20]] as const) {
    const page = await dispatchReports(new Request(
      `https://x/tokentracker-leaderboard?period=total&${query}&user_id=${who}`,
    ), publicEnv);
    expect(await page!.json()).toMatchObject({ me: { total_tokens: expected } });
  }
});

it("does not invalidate a running total build on the next maintenance tick", async () => {
  const started = new Date(Date.now() - 120_000).toISOString();
  await db.batch([
    db.prepare("INSERT OR REPLACE INTO report_refresh_claim VALUES ('total',?)").bind(started),
    db.prepare("INSERT INTO report_refresh_claim VALUES ('total-build','in-progress')"),
    db.prepare("INSERT INTO report_dirty_days VALUES ('2020-01-01') ON CONFLICT DO NOTHING"),
  ]);
  try {
    expect(await scheduledReports("*/2 * * * *", publicEnv)).toMatchObject({ skipped: true });
    expect(await scheduledReports("23 */6 * * *", publicEnv)).toMatchObject({ skipped: true });
    expect(await db.prepare("SELECT started_at FROM report_refresh_claim WHERE kind='total-build'").first("started_at")).toBe("in-progress");
    expect(await db.prepare("SELECT day FROM report_dirty_days WHERE day='2020-01-01'").first("day")).toBe("2020-01-01");
  } finally {
    await db.prepare("DELETE FROM report_refresh_claim WHERE kind IN ('total-build','total')").run();
    await db.prepare("DELETE FROM report_dirty_days WHERE day='2020-01-01'").run();
  }
});

it("releases only the rejected lifetime build after a new missing day appears", async () => {
  const claims = (kind: string) => db.prepare(
    "SELECT started_at FROM report_refresh_claim WHERE kind=?",
  ).bind(kind).first("started_at");
  const snapshot = async () => (await db.prepare(
    "SELECT user_id,total_tokens,generated_at FROM tokentracker_leaderboard_snapshots WHERE period='total' ORDER BY user_id",
  ).all()).results;
  await refreshRanking(publicEnv, "total", true);
  const before = await snapshot();
  expect(before.length).toBeGreaterThan(0);
  for (const superseded of [false, true]) {
    await db.prepare("DELETE FROM report_total_parts").run();
    await db.prepare(`CREATE TRIGGER new_day_during_build AFTER INSERT ON report_total_parts BEGIN
      INSERT OR IGNORE INTO report_dirty_days VALUES ('2001-02-03');
      ${superseded ? "UPDATE report_refresh_claim SET started_at='newer-owner' WHERE kind='total-build';" : ""}
    END`).run();
    try {
      expect(await refreshRanking(publicEnv, "total", true)).toMatchObject({
        skipped: true, caught_up: false, upserted: 0,
      });
      expect(await claims("total-build")).toBe(superseded ? "newer-owner" : null);
      expect(await claims("total-requested")).toBeTruthy();
      expect(await db.prepare("SELECT 1 FROM report_dirty_days WHERE day='2001-02-03'").first()).toBeTruthy();
      expect(await snapshot()).toEqual(before);
    } finally {
      await db.prepare("DROP TRIGGER new_day_during_build").run();
      await db.prepare("DELETE FROM report_refresh_claim WHERE kind='total-build' AND started_at='newer-owner'").run();
      await db.prepare("DELETE FROM report_dirty_days WHERE day='2001-02-03'").run();
    }
  }
  await refreshRanking(publicEnv, "total", true);
  expect(await claims("total-build")).toBeNull();
  expect(await claims("total-requested")).toBeNull();
});

it("retains the last complete total and releases a failed build for the next tick", async () => {
  const snapshot = async () => (await db.prepare(
    "SELECT user_id,total_tokens,generated_at FROM tokentracker_leaderboard_snapshots WHERE period='total' ORDER BY user_id",
  ).all()).results;
  const claim = (kind: string) => db.prepare(
    "SELECT started_at FROM report_refresh_claim WHERE kind=?",
  ).bind(kind).first("started_at");
  await refreshRanking(publicEnv, "total", true);
  const before = await snapshot();
  expect(before.length).toBeGreaterThan(0);
  for (const table of ["report_total_parts", "tokentracker_leaderboard_snapshots"]) {
    await db.prepare(`CREATE TRIGGER fail_publication BEFORE INSERT ON ${table} BEGIN
      SELECT RAISE(ABORT,'injected publication failure');
    END`).run();
    try {
      await expect(refreshRanking(publicEnv, "total", true)).rejects.toThrow(/injected publication failure/);
      expect(await claim("total-build")).toBeNull();
      expect(await claim("total-requested")).toBeTruthy();
      expect(await snapshot()).toEqual(before);
    } finally {
      await db.prepare("DROP TRIGGER fail_publication").run();
    }
  }
  await refreshRanking(publicEnv, "total", true);
  expect(await claim("total-build")).toBeNull();
  expect(await claim("total-requested")).toBeNull();
});

it("publishes the current UTC week even with more than 32 unresolved historical days", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const date = day + "T00:00:00.000000Z";
  await publish(user, true);
  await db.prepare(`INSERT INTO tokentracker_hourly
    (user_id,device_id,source,model,hour_start,total_tokens,input_tokens,created_at,updated_at)
    VALUES (?,?,'codex','week-rollover',?,17,17,?,?)`).bind(user, d1, date, date, date).run();
  await db.prepare(`INSERT OR IGNORE INTO report_dirty_days(day)
    WITH RECURSIVE dates(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM dates WHERE n<162)
    SELECT date('2020-01-01','+'||n||' days') FROM dates`).run();
  await scheduledReports("7,37 * * * *", publicEnv);
  const page = await dispatchReports(new Request(
    "https://x/functions/tokentracker-leaderboard?period=week&limit=100&offset=0&tools=1&user_id=" + user
  ), publicEnv);
  expect(page!.status).toBe(200);
  expect(await page!.json()).toMatchObject({ me: { user_id: user }, generated_at: expect.any(String) });
  expect(await db.prepare("SELECT count(*) AS n FROM report_dirty_days WHERE day LIKE '2020-%'").first("n")).toBe(162);
  expect(await db.prepare("SELECT total_tokens FROM tokentracker_leaderboard_rollup_daily_v2 WHERE model='week-rollover'").first("total_tokens")).toBe(17);
  await db.prepare("DELETE FROM report_dirty_days WHERE day LIKE '2020-%'").run();
  await db.prepare("DELETE FROM tokentracker_hourly WHERE model='week-rollover'").run();
  await db.prepare("DELETE FROM report_refresh_claim WHERE kind='week'").run();
});

it("recovers provider-reported costs for legacy December peak rollups before publishing", async () => {
  const who = "december-legacy-cost", dev = "december-legacy-cost-device";
  await account(who);
  await publish(who, true);
  await db.prepare("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,?,?)").bind(dev,who,"cost",t).run();
  const days = ["2026-11-30", "2026-12-01"];
  const models = ["gemini-4-carbon-control", "gemini-4-argon", "gpt-5.6-sol"];
  for (const day of days) for (const model of models) {
    await db.prepare(
      "INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,total_cost_usd,created_at,updated_at) VALUES(?,?,'grok',?,?,1000000,1000000,'1.25',?,?)"
    ).bind(who,dev,model,day+"T02:00:00.000000Z",t,t).run();
  }
  for (const day of days) {
    await db.batch(rebuildReportDayStatements(db,day));
    await db.prepare("UPDATE tokentracker_leaderboard_rollup_daily_v2 SET pricing_tier='peak',cost_provenance=NULL WHERE user_id=? AND day=?").bind(who,day).run();
  }
  await db.batch(days.flatMap(day => [
    db.prepare("DELETE FROM report_dirty_days WHERE day=?").bind(day),
    db.prepare("DELETE FROM report_changed_accounts WHERE day=?").bind(day),
  ]));
  const rollups = async () => (await db.prepare("SELECT day,model,pricing_tier,input_tokens,cost_provenance FROM tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=? ORDER BY day,model").bind(who).all<any>()).results;
  expect((await rollups()).every(r => r.pricing_tier === "peak" && r.cost_provenance === null)).toBe(true);
  const e = {DB:db,LEADERBOARD_BLOCKED_USER_IDS:""};
  try {
    await refreshRanking(e,"total",true);
    const recovered = await rollups();
    expect(recovered).toHaveLength(6);
    for (const r of recovered) {
      expect(r.pricing_tier).toBe("peak");
      expect(r.input_tokens).toBe(1000000);
      expect(JSON.parse(r.cost_provenance).reported_usd).toBeCloseTo(1.25,8);
    }
    const snapshot = () => db.prepare("SELECT estimated_cost_usd FROM tokentracker_leaderboard_snapshots WHERE user_id=? AND period='total' ORDER BY generated_at DESC LIMIT 1").bind(who).first<string>("estimated_cost_usd");
    expect(Number(await snapshot())).toBeCloseTo(7.5,2);

    // Matching effective tiers must still require matching token counters.
    await db.prepare("UPDATE tokentracker_leaderboard_rollup_daily_v2 SET cost_provenance=NULL,input_tokens=input_tokens+1 WHERE user_id=? AND day='2026-12-01' AND model='gpt-5.6-sol'").bind(who).run();
    await expect(refreshRanking(e,"total",true)).rejects.toThrow("Historical cost basis unavailable");
    expect((await rollups()).find(r => r.day === "2026-12-01" && r.model === "gpt-5.6-sol").cost_provenance).toBeNull();
  } finally {
    await db.prepare("DELETE FROM tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=?").bind(who).run();
    await db.prepare("DELETE FROM tokentracker_hourly WHERE user_id=?").bind(who).run();
    for (const day of days) await db.batch([
      db.prepare("DELETE FROM report_dirty_days WHERE day=?").bind(day),
      db.prepare("DELETE FROM report_changed_accounts WHERE day=?").bind(day),
    ]);
  }
});

it("regenerates December rates from the current Worker resolver without copying stale peak rates", async () => {
  const who = "december-stale-rates";
  await account(who);
  await publish(who,true);
  const entries = [
    ["antigravity","gemini-4-carbon-control",[0,0,0,0,0],[4,20,0.2,0,20]],
    ["codex","gpt-5.6-cyber",[4,20,0.4,5,20],[12.5,75,1.25,15.625,0]],
    ["cursor","gpt-5.6-sol",[4,20,0.4,5,20],[5,30,0.5,6.25,30]],
  ] as const;
  const select = async (source:string,model:string,tier:string) => {
    const r=await db.prepare("SELECT input,output,cached,creation,reasoning FROM report_model_rates WHERE source=? AND model=? AND pricing_tier=?").bind(source,model,tier).first<any>();
    return r ? [r.input,r.output,r.cached,r.creation,r.reasoning] : null;
  };
  try {
    for (const [source,model,old] of entries) {
      await db.prepare("DELETE FROM report_model_rates WHERE source=? AND model=?").bind(source,model).run();
      for (const tier of ["peak","december_2026"]) {
        await db.prepare("INSERT INTO report_model_rates(source,model,pricing_tier,input,output,cached,creation,reasoning) VALUES(?,?,?,?,?,?,?,?)").bind(source,model,tier,...old).run();
      }
      for (const day of ["2026-11-29","2026-12-02"]) {
        await db.prepare("INSERT INTO tokentracker_leaderboard_rollup_daily_v2(user_id,source,model,day,pricing_tier,total_tokens,input_tokens,output_tokens,cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens) VALUES(?,?,?,?, 'peak',1000000,1000000,0,0,0,0)").bind(who,source,model,day).run();
      }
    }
    await db.prepare(decemberPricingMigration.replace(/^--.*$/gm,"").trim().replace(/;$/, "")).run();
    for (const [source,model,old] of entries) {
      expect(await select(source,model,"peak")).toEqual(old);
      expect(await select(source,model,"december_2026")).toBeNull();
    }
    await refreshRanking({DB:db,LEADERBOARD_BLOCKED_USER_IDS:""},"total",true);
    for (const [source,model,old,current] of entries) {
      expect(await select(source,model,"peak")).toEqual(old);
      expect(await select(source,model,"december_2026")).toEqual(current);
    }
    const snapshot=await db.prepare("SELECT estimated_cost_usd FROM tokentracker_leaderboard_snapshots WHERE user_id=? AND period='total' ORDER BY generated_at DESC LIMIT 1").bind(who).first<string>("estimated_cost_usd");
    // Historical published values remain tied to the preserved peak cache.
    expect(Number(snapshot)).toBeCloseTo(0+4+4+4+12.5+5,2);
  } finally {
    await db.prepare("DELETE FROM tokentracker_leaderboard_rollup_daily_v2 WHERE user_id=?").bind(who).run();
  }
});

it("matches recorded, partial, explicit zero, allocated and legacy costs across all five consumers",async()=>{
  const who="cost-reader", dev="cost-reader-laptop";
  await account(who);
  await publish(who, true);
  await db.prepare("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,?,?)").bind(dev,who,"cost",t).run();
  const zeros={input_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0,reasoning_output_tokens:0};
  const proof=(n:number,missing:number,allocated=false)=>({version:1,reported_usd:n,reported_events:1,missing_events:missing>0?1:0,
    allocated_events:allocated?1:0,origins:[allocated?"grok_allocated":"grok_usd"],unreported_tokens:{...zeros,input_tokens:missing}});
  const rows=[
    ["grok","grok-4.7",1_000_000,1.25,proof(1.25,500_000),"mixed",2.25],
    ["grok","grok-4.7:batch",1_000_000,0.12,proof(0.12,300_000),"mixed",0.12],
    ["grok","grok-4.7-flex",100,0.15,proof(0.15,0,true),"allocated",0.15],
    ["grok","legacy",15,0.03,null,"provider_reported",0.03],
    ["grok","grok-build-free",15,99.95,proof(99.95,0),"model_pricing",0],
    ["cursor","grok-bot-reported",20,0.4,{...proof(0.4,0),origins:["cursor_csv_cost"]},"provider_reported",0.4],
    ["cursor","grok-bot-zero",20,0,{...proof(0,0),origins:["cursor_total_cents"]},"provider_reported",0],
    ["cursor","grok-bot-opaque",20,1.15,null,"unpriced",0]
  ] as const;
  const day=new Date().toISOString().slice(0,10),hour=day+"T02:00:00.000000Z";
  for(const [src,model,input,usd,cov] of rows) await db.prepare(
    "INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,total_cost_usd,cost_coverage,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
  ).bind(who,dev,src,model,hour,input,input,String(usd),cov?JSON.stringify(cov):null,t,t).run();
  const r=(k:string)=>accountReport(new Request("https://x/?from="+day+"&to="+day),db,who,k,allowed);
  const breakdown=await (await r("model-breakdown")).json() as any;
  for(const [source,model,,,,label,cost] of rows) {
    const m=breakdown.sources.find((v:any)=>v.source===source).models.find((v:any)=>v.model===model);
    expect(m.cost_source,model).toBe(label);expect(Number(m.totals.total_cost_usd),model).toBeCloseTo(cost,8);
    if(label==="allocated")expect(m.has_allocated_cost).toBe(true);
  }
  const expected=rows.reduce((sum,x)=>sum+x[6],0);
  expect(Number(((await (await r("daily")).json()) as any).data[0].total_cost_usd)).toBeCloseTo(expected);
  expect(Number(((await (await r("summary")).json()) as any).totals.total_cost_usd)).toBeCloseTo(expected);
  const e={DB:db,LEADERBOARD_BLOCKED_USER_IDS:""};
  await refreshRanking(e,"total",true);
  const snapshot=()=>db.prepare("SELECT estimated_cost_usd FROM tokentracker_leaderboard_snapshots WHERE user_id=? AND period='total' ORDER BY generated_at DESC LIMIT 1").bind(who).first<string>("estimated_cost_usd");
  expect(Number(await snapshot())).toBeCloseTo(expected,2);
  const profile=await profileReport(new Request("https://x/?period=week&user_id="+who),db,null,new Set());
  expect(Number((await profile.json() as any).totals.estimated_cost_usd)).toBeCloseTo(expected,8);
  // A restored pre-migration rollup can acquire evidence only from the matching token basis.
  await db.prepare("UPDATE tokentracker_leaderboard_rollup_daily_v2 SET cost_provenance=NULL WHERE user_id=?").bind(who).run();
  await refreshRanking(e,"total",true);
  expect(Number(await snapshot())).toBeCloseTo(expected,2);
  await db.prepare("UPDATE tokentracker_leaderboard_rollup_daily_v2 SET cost_provenance=NULL,input_tokens=input_tokens+1 WHERE user_id=? AND model='grok-4.7'").bind(who).run();
  await expect(refreshRanking(e,"total",true)).rejects.toThrow("cost basis unavailable");
  expect(Number(await snapshot())).toBeCloseTo(expected,2);
});

it("rejects equal-ranked conflicting recorded costs for an account-level source and preserves the published ranking",async()=>{
  const u="tie-cursor-user",day=new Date().toISOString().slice(0,10),hour=day+"T00:00:00.000000Z";
  const unreported_tokens={input_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0,reasoning_output_tokens:0};
  for (const [device,usd] of [["tie-laptop-a",0.2],["tie-laptop-b",0.3]] as const){
    await db.prepare("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,?,?)").bind(device,u,device,t).run();
    const cov={version:1,reported_usd:usd,reported_events:1,missing_events:0,allocated_events:0,origins:["cursor_csv_cost"],unreported_tokens};
    await db.prepare("INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,total_cost_usd,cost_coverage,created_at,updated_at) VALUES(?,?,'cursor','grok-bot-x',?,5,5,?,?,?,?)")
      .bind(u,device,hour,String(usd),JSON.stringify(cov),t,t).run();
  }
  await db.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE device_id='tie-laptop-a'").run();
  const req=new Request("https://x/?from="+day+"&to="+day);
  await expect(accountReport(req,db,u,"daily",allowed)).rejects.toThrow("Cost provenance inventory unavailable");
  const count=()=>db.prepare("SELECT count(*) AS n FROM tokentracker_leaderboard_snapshots").first<number>("n");
  const baseline=await count();
  await expect(refreshRanking({DB:db,LEADERBOARD_BLOCKED_USER_IDS:""},"week",true)).rejects.toThrow();
  expect(await count()).toBe(baseline);
  const noCost=await accountReport(req,db,u,"monthly",allowed);
  expect(noCost.status).toBe(200);
});

it("folds source flags across days within a pricing tier before assigning the model label",async()=>{
  const u="cost-days-user",d="cost-days-device";
  await db.prepare("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,?,?)").bind(d,u,d,t).run();
  for (const [day,allocated] of [["2026-11-01",false],["2026-11-02",true]] as const){
    const cov={version:1,reported_usd:0.12,reported_events:1,missing_events:0,allocated_events:allocated?1:0,
      origins:[allocated?"grok_allocated":"grok_usd"],unreported_tokens:{input_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0,reasoning_output_tokens:0}};
    await db.prepare("INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,total_cost_usd,cost_coverage,created_at,updated_at) VALUES(?,?,'grok','grok-4.7',?,10,10,'0.12',?,?,?)")
       .bind(u,d,day+"T01:00:00.000000Z",JSON.stringify(cov),t,t).run();
  }
  const res=await accountReport(new Request("https://x/?from=2026-11-01&to=2026-11-02"),db,u,"model-breakdown",allowed);
  const obj=await res.json() as any;
  expect(obj.sources[0].models[0]).toMatchObject({cost_source:"allocated",has_allocated_cost:true,totals:{total_cost_usd:"0.240000"}});
});

it("keeps the same tie winner when only one device has moved to the archive", async () => {
  const day = "2026-03-15", stamp = day + "T01:00:00.000000Z";
  const rows = () => accountUsage(db, user, null, day, day, "hour", reportClock("UTC", null));
  try {
    for (const [id, n] of [[d1, 3], [d2, 7]] as const) {
      await db.prepare(`INSERT INTO tokentracker_hourly
        (user_id,device_id,source,model,hour_start,total_tokens,input_tokens,conversations,created_at,updated_at)
        VALUES(?,?,'codex','tie-check',?,10,?,?,?,?)`).bind(user,id,stamp,n,n,t,t).run();
    }
    const before = await rows();
    expect(before).toHaveLength(1);
    await db.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE model='tie-check' AND device_id=?")
      .bind(d1).run();
    expect(await rows()).toEqual(before);
  } finally {
    await db.prepare("INSERT INTO hourly_restore SELECT * FROM hourly_restore WHERE model='tie-check'").run();
    await db.prepare("DELETE FROM tokentracker_hourly WHERE model='tie-check'").run();
  }
});

it("distinguishes free local Arka usage and free routes from unknown models", () => {
  for (const source of ["ollama", "mlx", "lmstudio"]) {
    const row = {
      bucket: "",
      source,
      model: "arka-1.3-max",
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
    } as Parameters<typeof computeRowCost>[0];
    expect(computeRowCost(row), source).toBe(0);
    expect(publicRowCost(row), source).toBe(0);
  }
  expect(getUsageModelPricing("arka-1.3-max", "ollama").status).toBe("free");
  expect(getUsageModelPricing("arka-1.2-max:free", "opencode").status).toBe("free");
  expect(getUsageModelPricing("arka-1.4-max", "opencode").status).toBe("unpriced");
  for (const model of ["(Free) Arka 1.3 Max", "(Free) openai/arka-1.3-max", "cline-pass-openai/arka-1.3-max", "cline-free-openai/arka-1.2-max"]) {
    expect(getUsageModelPricing(model, "cursor").status, model).toBe("free");
  }
});

it("counts Muse reasoning once and keeps routed Arka subscription usage free", () => {
  const row = {
    bucket: "",
    source: "muse",
    model: "arka-1.3-max",
    pricing_tier: "peak",
    input_tokens: 0,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 250_000,
  } as Parameters<typeof computeRowCost>[0];
  expect(computeRowCost(row)).toBeCloseTo(0.4, 9);
  expect(publicRowCost(row)).toBeCloseTo(0.4, 9);
  for (const source of ["pi-github-copilot", "pi-copilot", "prime-agent-github-copilot", "prime-agent-copilot"]) {
    expect(computeRowCost({ ...row, source }), source).toBe(0);
    expect(publicRowCost({ ...row, source }), source).toBe(0);
  }
});

it("prices Antigravity Arka IDs and ignores local routes with surrounding whitespace", () => {
  const row = (model: string, source: string) =>
    ({
      bucket: "",
      source,
      model,
      pricing_tier: "peak",
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
    }) as Parameters<typeof computeRowCost>[0];
  for (const model of ["antigravity-arka-1.3-max", "antigravity-arka-1.2-max"]) {
    expect(computeRowCost(row(model, "antigravity")), model).toBeCloseTo(0.1, 9);
    expect(publicRowCost(row(model, "antigravity")), model).toBeCloseTo(0.1, 9);
  }
  expect(computeRowCost(row("local / Arka 1.3 Max", "cursor"))).toBe(0);
  expect(publicRowCost(row("local / Arka 1.3 Max", "cursor"))).toBe(0);
});
