import type { BillingEnvironment } from "./billing-membership";
import {
  accountLimits,
  singleActiveSlot,
  singleMachinePlan,
} from "./device-limits";
import { cloudCostSource } from "./report-cost-provenance";
import {
  accountUsage,
  accountUsageStatement,
  deviceTotalsStatement,
  decodeUsage,
  rollingUsageStatement,
  rollingTotalsStatement,
  heatmapUsage,
  type UsageRecord,
  DAY,
  quantities,
  reportClock,
  shiftDay,
} from "./report-usage";
import type { Clock, UsageRow } from "./report-usage";
import { computeRowCost, getUsageModelPricing } from "./report-pricing";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
  "Cache-Control": "private, no-store",
};
export const reportJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: cors });
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const deviceIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ReportMembership {
  environment?: BillingEnvironment;
  status: string;
  phase: string;
  can_read_cloud: boolean;
  machine_limit?: number | null;
}
function historyStart(membership: ReportMembership, hourly: boolean) {
  if (membership.phase !== "active" || membership.status === "self_hosted")
    return null;
  const now = new Date();
  if (hourly) return shiftDay(isoDay(now), -89);
  // Postgres interval subtraction clamps leap-day to the last day of February.
  const monthStart = new Date(
    Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth(), 1),
  );
  const monthEnd = new Date(
    Date.UTC(now.getUTCFullYear() - 2, now.getUTCMonth() + 1, 0),
  );
  monthStart.setUTCDate(Math.min(now.getUTCDate(), monthEnd.getUTCDate()));
  return isoDay(monthStart);
}

function emptyTotals() {
  return {
    total_tokens: 0,
    billable_total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    conversation_count: 0,
  };
}
function addTotals(totals: ReturnType<typeof emptyTotals>, row: UsageRow) {
  for (const key of quantities) {
    if (key === "conversations") totals.conversation_count += row.conversations;
    else totals[key] += row[key];
  }
  totals.billable_total_tokens += row.total_tokens;
}
type BucketTotals = ReturnType<typeof emptyTotals> & {
  models: Record<string, number>;
  total_cost_usd?: number;
};
function addBucket(buckets: Map<string, BucketTotals>, row: UsageRow, price?: number) {
  let b = buckets.get(row.bucket);
  if (!b) {
    b = { ...emptyTotals(), models: Object.create(null) };
    buckets.set(row.bucket, b);
  }
  addTotals(b, row);
  if (price !== undefined) b.total_cost_usd = (b.total_cost_usd ?? 0) + price;
  const model = row.model || "unknown";
  b.models[model] = (b.models[model] || 0) + row.total_tokens;
}
function bucketData(rows: UsageRow[], cost: boolean) {
  const buckets = new Map<string, BucketTotals>();
  for (const row of rows) addBucket(buckets, row, cost ? computeRowCost(row) : undefined);
  return buckets;
}

function breakdown(rows: UsageRow[], from: string, to: string) {
  type Model = {
    model: string;
    cost: number;
    costSource?: string;
    allocated?: boolean;
    totals: ReturnType<typeof emptyTotals>;
  };
  type Source = {
    source: string;
    totals: ReturnType<typeof emptyTotals>;
    models: Map<string, Model>;
  };
  const sources = new Map<string, Source>();
  for (const row of rows) {
    const source = row.source || "unknown",
      model = row.model?.trim() || "unknown";
    let s = sources.get(source);
    if (!s) {
      s = { source, totals: emptyTotals(), models: new Map() };
      sources.set(source, s);
    }
    let m = s.models.get(model);
    if (!m) {
      m = { model, cost: 0, totals: emptyTotals() };
      s.models.set(model, m);
    }
    addTotals(s.totals, row);
    addTotals(m.totals, row);
    m.cost += computeRowCost(row);
    const sourceOfCost = cloudCostSource(
      row,
      getUsageModelPricing(model, source).status === "priced",
    );
    m.costSource =
      m.costSource && m.costSource !== sourceOfCost ? "mixed" : sourceOfCost;
    m.allocated ||= Boolean(row.cost_provenance?.has_allocated);
  }
  const result = [...sources.values()]
    .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
    .map((s) => {
      const models = [...s.models.values()]
        .sort(
          (a, b) =>
            b.totals.total_tokens - a.totals.total_tokens ||
            (a.model < b.model ? -1 : a.model > b.model ? 1 : 0),
        )
        .map((m) => ({
          model: m.model,
          model_id: m.model,
          pricing: getUsageModelPricing(m.model, s.source),
          cost_source: m.costSource || "model_pricing",
          ...(m.allocated ? { has_allocated_cost: true } : {}),
          totals: { ...m.totals, total_cost_usd: m.cost.toFixed(6) },
        }));
      const cost = models.reduce(
        (sum, m) => sum + Number(m.totals.total_cost_usd),
        0,
      );
      return {
        source: s.source,
        totals: { ...s.totals, total_cost_usd: cost.toFixed(6) },
        models,
      };
    });
  return {
    from,
    to,
    days: 0,
    sources: result,
    pricing: {
      model: "per-model",
      pricing_mode: "per_token_type",
      source: "litellm",
      effective_from: isoDay(new Date()),
    },
  };
}

type RollingRow = Pick<UsageRow, "bucket" | "total_tokens" | "conversations">;
type RollingTotals = Record<
  | "week_days"
  | "month_days"
  | "week_tokens"
  | "month_tokens"
  | "week_conversations"
  | "month_conversations"
  | "magnitude",
  number
>;
// The trend and today's card share a read, but not the selected date range.
type DailySummary = "1" | "last_day" | null;
function summary(
  rows: UsageRow[],
  rolling: RollingRow[],
  from: string,
  to: string,
  today: string,
  additional: RollingTotals[],
  includeDaily: DailySummary,
) {
  let cost = 0;
  const totals = emptyTotals();
  const daily = includeDaily ? new Map<string, BucketTotals>() : null;
  const days = new Set<string>();
  for (const row of rows) {
    const price = computeRowCost(row);
    if (daily) addBucket(daily, row, price);
    else days.add(row.bucket);
    if (includeDaily === "last_day" && row.bucket !== to) continue;
    addTotals(totals, row);
    cost += price;
  }
  const roll = (n: number) => {
    const start = shiftDay(today, 1 - n);
    let tokens = 0,
      conversations = 0;
    const active = new Set<string>();
    for (const row of rolling)
      if (row.bucket >= start && row.bucket <= today) {
        active.add(row.bucket);
        tokens += row.total_tokens;
        conversations += row.conversations;
      }
    let activeDays = active.size;
    for (const part of additional) {
      activeDays += n === 7 ? part.week_days : part.month_days;
      tokens += n === 7 ? part.week_tokens : part.month_tokens;
      conversations +=
        n === 7 ? part.week_conversations : part.month_conversations;
    }
    return {
      from: start,
      to: today,
      active_days: activeDays,
      totals: {
        billable_total_tokens: tokens,
        conversation_count: conversations,
      },
      ...(n === 30
        ? {
            avg_per_active_day: activeDays
              ? Math.round(tokens / activeDays)
              : 0,
          }
        : {}),
    };
  };
  const result = {
    from: includeDaily === "last_day" ? to : from,
    to,
    days: includeDaily === "last_day" ? Number(daily?.has(to)) : daily?.size ?? days.size,
    totals: { ...totals, total_cost_usd: cost.toFixed(6) },
    rolling: { last_7d: roll(7), last_30d: roll(30) },
  };
  if (!daily) return result;
  return { from, to, data: [...daily].map(([day, values]) => ({ day, ...values })), summary: result };
}

function heatmap(
  rows: Pick<UsageRow, "model" | "bucket" | "total_tokens">[],
  from: string,
  to: string,
  p: URLSearchParams,
) {
  const values = new Map<
    string,
    { total_tokens: number; models: Record<string, number> }
  >();
  for (const row of rows) {
    const day = values.get(row.bucket) ?? {
      total_tokens: 0,
      models: Object.create(null),
    };
    day.total_tokens += row.total_tokens;
    const model = row.model || "unknown";
    day.models[model] = (day.models[model] ?? 0) + row.total_tokens;
    values.set(row.bucket, day);
  }

  const week_starts_on =
    p.get("week_starts_on")?.toLowerCase() === "mon" ? "mon" : "sun";
  const max = Math.max(0, ...[...values.values()].map((v) => v.total_tokens));
  const active_days = [...values.values()].filter(
    (v) => v.total_tokens > 0,
  ).length;
  const base = { from, to, week_starts_on, active_days, streak_days: 0 };
  if (p.get("format") === "compact") {
    const indexes = new Map<string, number>();
    const days = [...values].map(([d, v]) => {
      const pairs: number[] = [];
      for (const [model, tokens] of Object.entries(v.models)) {
        if (!indexes.has(model)) indexes.set(model, indexes.size);
        pairs.push(indexes.get(model)!, tokens);
      }
      return [d, v.total_tokens, pairs];
    });
    return {
      ...base,
      format: "compact",
      max_value: max,
      model_names: [...indexes.keys()],
      days,
    };
  }
  const cells = [];
  for (let d = from; d <= to; d = shiftDay(d, 1)) {
    const b = values.get(d),
      v = b?.total_tokens || 0;
    cells.push({
      day: d,
      total_tokens: v,
      billable_total_tokens: v,
      level: v > 0 ? Math.ceil((v / max) * 4) : 0,
      models: b?.models ?? null,
    });
  }
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return { ...base, weeks };
}

interface Device {
  id: string;
  device_name: string | null;
  platform: string | null;
  created_at: string;
}

// Resolve the single physical slot before applying any client filter. All
// subqueries in one response use the same server-approved set of device IDs.
async function singleMachineDevices(
  db: D1Database,
  user: string,
  environment: BillingEnvironment,
  filter: string[],
) {
  if (filter.length > 1) return [];
  // Hourly usage has no environment column. A shared live/sandbox device
  // cannot be attributed safely.
  const result = await db
    .prepare(
      `SELECT d.id,d.device_name,d.platform,d.created_at
     FROM tokentracker_cloud_machine_aliases a
     JOIN tokentracker_devices d ON d.user_id=a.user_id AND d.id=a.alias AND d.revoked_at IS NULL
     WHERE a.user_id=?1 AND a.environment=?2 AND a.kind='device'
       AND a.machine_id=${singleActiveSlot}
       AND (?3 IS NULL OR d.id=?3)
       AND NOT EXISTS (
         SELECT 1 FROM tokentracker_cloud_machine_aliases other WHERE other.user_id=?1
           AND other.kind='device' AND other.alias=d.id AND other.environment<>?2)`,
    )
    .bind(user, environment, filter[0] ?? null)
    .all<Device>();
  return result.results;
}

// A null query represents an empty window. Preserve tuple positions when
// batching the remaining statements against one D1 snapshot.
async function reportRows<T extends unknown[]>(
  db: D1Database,
  parts: (D1PreparedStatement | null)[],
): Promise<{ [K in keyof T]: T[K][] }> {
  const statements = parts.filter((s) => s !== null);
  const results = statements.length ? await db.batch(statements) : [];
  let index = 0;
  return parts.map((s) => (s ? results[index++].results : [])) as {
    [K in keyof T]: T[K][];
  };
}
async function deviceReport(
  db: D1Database,
  user: string,
  from: string,
  to: string,
  clock: Clock,
  scoped?: Device[],
) {
  const allowed = scoped?.map((device) => device.id);
  const [active, usage, accounts] = await reportRows<
    [Device, { device_id: string; tokens: number }, UsageRow]
  >(db, [
    scoped
      ? null
      : db
          .prepare(
            "SELECT id,device_name,platform,created_at FROM tokentracker_devices WHERE user_id=? AND revoked_at IS NULL",
          )
          .bind(user),
    deviceTotalsStatement(db, user, from, to, clock, allowed),
    accountUsageStatement(
      db,
      user,
      null,
      from,
      to,
      "day",
      clock,
      true,
      false,
      allowed,
    ),
  ]);
  const totals = new Map(
    usage.map(({ device_id, tokens }) => [device_id, tokens]),
  );
  const out = (scoped ?? active).map((device) => ({
    ...device,
    total_tokens: totals.get(device.id) ?? 0,
  }));
  const bySource = new Map<string, number>();
  for (const row of accounts)
    bySource.set(
      row.source,
      (bySource.get(row.source) || 0) + row.total_tokens,
    );
  return {
    from,
    to,
    devices: out.sort((a, b) => b.total_tokens - a.total_tokens),
    account_sources: [...bySource]
      .map(([source, total_tokens]) => ({ source, total_tokens }))
      .filter((s) => s.total_tokens > 0)
      .sort((a, b) => b.total_tokens - a.total_tokens),
  };
}
async function summaryReport(
  db: D1Database,
  user: string,
  id: string | null,
  from: string,
  to: string,
  today: string,
  clock: Clock,
  allowed?: string[],
  includeDaily: DailySummary = null,
) {
  const first = shiftDay(today, -29);
  const selected = accountUsageStatement(
    db,
    user,
    id,
    from,
    to,
    "day",
    clock,
    false,
    true,
    allowed,
  );
  if (allowed && allowed.length !== 1) {
    const coversMonth = from <= first && to >= today;
    const [main2, extra] = await reportRows<[UsageRecord, UsageRecord]>(db, [
      selected,
      coversMonth
        ? null
        : accountUsageStatement(
            db,
            user,
            id,
            first,
            today,
            "day",
            clock,
            false,
            false,
            allowed,
          ),
    ]);
    const rows2 = decodeUsage(main2);
    return summary(rows2, coversMonth ? rows2 : extra, from, to, today, [], includeDaily);
  }
  const gaps: [string, string][] = [];
  const overlap = from <= to && to >= first && from <= today;
  if (!overlap) gaps.push([first, today]);
  else {
    if (from > first) gaps.push([first, shiftDay(from, -1)]);
    if (to < today) gaps.push([shiftDay(to, 1), today]);
  }
  const weekStart = shiftDay(today, -6);
  const [main, ...parts] = await reportRows<[UsageRecord, ...RollingTotals[]]>(
    db,
    [
      selected,
      ...gaps.map(([start, end]) =>
        rollingTotalsStatement(db, user, id, start, end, clock, weekStart, allowed?.[0]),
      ),
    ],
  );
  const rows = decodeUsage(main),
    rolling = overlap ? rows : [];
  const additional = parts.flat();
  if (additional.length) {
    let magnitude = 0;
    for (const row of rolling) {
      if (row.bucket >= first && row.bucket <= today)
        magnitude += Math.abs(row.total_tokens) + Math.abs(row.conversations);
    }
    for (const part of additional) magnitude += part.magnitude;
    if (!Number.isSafeInteger(magnitude)) {
      const [precise, ...ordered] = await reportRows<
        [UsageRecord, ...RollingRow[]]
      >(db, [
        selected,
        ...gaps.map(([start, end]) =>
          rollingUsageStatement(db, user, id, start, end, clock, allowed?.[0]),
        ),
      ]);
      const current = decodeUsage(precise);
      return summary(
        current,
        [...(overlap ? current : []), ...ordered.flat()],
        from,
        to,
        today,
        [],
        includeDaily,
      );
    }
  }
  return summary(rows, rolling, from, to, today, additional, includeDaily);
}
function validDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(day + "T00:00:00Z");
  return Number.isFinite(+d) && isoDay(d) === day;
}

export async function accountReport(
  req: Request,
  db: D1Database,
  user: string,
  kind: string,
  membership: ReportMembership,
) {
  const p = new URL(req.url).searchParams;
  const recovery_url = "https://www.tokentracker.cc/cloud";
  const scope = p.getAll("device_scope");
  const single =
    scope.length === 1 &&
    scope[0] === "single_if_free" &&
    singleMachinePlan(membership);
  if (!membership.can_read_cloud && !single) {
    const code =
      membership.status === "expired"
        ? "cloud_read_only_expired"
        : "cloud_membership_required";
    return reportJson(
      { ok: false, status: 402, code, error: code, membership, recovery_url },
      402,
    );
  }
  let scoped: Device[] | undefined;
  if (single || kind === "limits") {
    if (!membership.environment)
      return reportJson({ error: "Cloud access unavailable" }, 503);
    const filter = p.getAll("device_id");
    if (kind === "limits")
      return reportJson(
        await accountLimits(
          db,
          user,
          membership.environment,
          single ? filter : undefined,
        ),
      );
    scoped = await singleMachineDevices(
      db,
      user,
      membership.environment,
      filter,
    );
  }
  const allowed = scoped?.map((device) => device.id);
  if (kind === "wrapped") {
    const offset = Number(p.get("tz_offset_minutes"));
    if (!Number.isInteger(offset) || offset < -720 || offset > 840)
      return reportJson({ error: "Invalid timezone offset" }, 400);
  }
  const clock =
    kind === "monthly"
      ? reportClock(null, null)
      : reportClock(p.get("tz"), p.get("tz_offset_minutes"));
  const today = clock.day(new Date());
  let from = p.get("from") || "",
    to = p.get("to") || "";
  if (kind === "wrapped") {
    // A whole calendar year is the only selectable interval. In particular,
    // never let from/to/day narrow the hour-of-day distribution to a day.
    const [year, extra] = p.getAll("year");
    if (extra !== undefined || !/^(20\d\d|2100)$/.test(year))
      return reportJson({ error: "Invalid year" }, 400);
    from = year + "-01-01";
    to = year + "-12-31";
  } else if (kind === "hourly") {
    from = to = p.get("day") || isoDay(new Date());
  } else if (kind === "heatmap") {
    to = to || today;
    if (!validDay(to)) return reportJson({ error: "Invalid date" }, 400);
    const raw = parseInt(p.get("weeks") || "52", 10);
    from = shiftDay(
      to,
      1 - 7 * (Number.isFinite(raw) ? Math.max(1, Math.min(raw, 104)) : 52),
    );
  } else if (kind === "monthly" && (!from || !to)) {
    const months = Math.min(36, parseInt(p.get("months") || "", 10));
    if (!(months > 0))
      return reportJson({ error: "Missing from/to or months" }, 400);
    to = to || isoDay(new Date());
    if (!validDay(to)) return reportJson({ error: "Invalid date" }, 400);
    const d = new Date(to + "T00:00:00Z");
    from =
      from ||
      isoDay(
        new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months + 1, 1)),
      );
  }
  if (!from || !to) return reportJson({ error: "Missing from/to" }, 400);
  if (!validDay(from) || !validDay(to))
    return reportJson({ error: "Invalid date" }, 400);
  if ((Date.parse(to) - Date.parse(from)) / DAY > 1095)
    from = shiftDay(to, -1095);
  const min = historyStart(membership, kind === "hourly");
  if (min && to < min) {
    const code = "cloud_history_window_exceeded";
    return reportJson(
      {
        ok: false,
        status: 400,
        code,
        error: code,
        membership,
        available_from: min,
        recovery_url,
      },
      400,
    );
  }
  if (min && from < min) from = min;
  const rawId = p.get("device_id");
  const id = rawId && deviceIdPattern.test(rawId) ? rawId : null;
  if (kind === "devices")
    return reportJson(await deviceReport(db, user, from, to, clock, scoped));
  if (kind === "wrapped") {
    const rows = await accountUsage(
      db,
      user,
      null,
      from,
      to,
      "day",
      clock,
      false,
      true,
      allowed,
    );
    const hours = await accountUsage(
      db,
      user,
      null,
      from,
      to,
      "hour-of-day",
      clock,
      false,
      false,
      allowed,
    );
    const hourly = Array<number>(24).fill(0);
    for (const row of hours) hourly[Number(row.bucket)] += row.total_tokens;
    return reportJson({
      ...(await deviceReport(db, user, from, to, clock, scoped)),
      year: Number(to.slice(0, 4)),
      daily: [...bucketData(rows, true)].map(([day, totals]) => ({
        day,
        ...totals,
      })),
      sources: breakdown(rows, from, to).sources,
      hourly,
    });
  }
  const mode = kind === "daily" ? p.get("include_summary") : null;
  const combined = mode === "1" || mode === "last_day" ? mode : null;
  if (kind === "summary" || combined)
    return reportJson(
      await summaryReport(db, user, id, from, to, today, clock, allowed, combined),
    );
  if (kind === "heatmap" && !allowed)
    return reportJson(
      heatmap(await heatmapUsage(db, user, id, from, to, clock), from, to, p),
    );
  const grain =
    kind === "model-breakdown"
      ? "all"
      : kind === "hourly"
        ? "hour"
        : kind === "monthly"
          ? "month"
          : "day";
  const rows = await accountUsage(
    db,
    user,
    id,
    from,
    to,
    grain,
    clock,
    false,
    ["daily", "summary", "model-breakdown"].includes(kind),
    allowed,
  );
  if (kind === "model-breakdown") return reportJson(breakdown(rows, from, to));
  if (kind === "heatmap") return reportJson(heatmap(rows, from, to, p));
  const data = [...bucketData(rows, kind === "daily")].map(([key, b]) => ({
    [grain]: key,
    ...b,
  }));
  return reportJson(
    kind === "hourly" ? { day: from, data } : { from, to, data },
  );
}
