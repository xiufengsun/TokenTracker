import { resolveDisplayTokens } from "../../lib/model-breakdown";
import { toFiniteNumber } from "../../lib/format";
import type { ShareCardModel, ShareCardPeriod } from "./build-share-card-data";

export interface TrendPoint {
  label: string;
  tokens: number;
}

export interface ShareStats {
  conversations: number | null;
  parts: number[];
  modelCount: number;
  hasUnspecifiedModels: boolean;
  models: Array<ShareCardModel & { remainder?: boolean }>;
  trend: TrendPoint[];
  grain: "hourly" | "daily" | "monthly" | "recent";
}

export interface ShareTrendRow {
  hour?: string;
  day?: string;
  future?: boolean;
  missing?: boolean;
  billable_total_tokens?: number | string | null;
  total_tokens?: number | string | null;
  value?: number;
}

export function isNamedModel(model: ShareCardModel): boolean {
  return !["", "unknown", "other", "others", "other models", "--", "—"].includes(model.name.trim().toLowerCase());
}

interface StatsInput {
  period: ShareCardPeriod;
  periodFrom: string | null;
  periodTo: string | null;
  today?: string;
  trendRows?: ShareTrendRow[];
  topModels?: ShareCardModel[] | null;
  summary: { conversation_count?: number; input_tokens?: number; output_tokens?: number; cached_input_tokens?: number } | null;
}

const DAY = 86_400_000;

export function buildShareStats({
  period, periodFrom, periodTo, today, trendRows = [], topModels, summary,
}: StatsInput): ShareStats {
  const all = (topModels ?? []).filter((m) => m && m.tokens > 0);
  const named = all.filter(isNamedModel);
  const result: ShareStats = {
    conversations: toFiniteNumber(summary?.conversation_count),
    parts: [summary?.input_tokens, summary?.output_tokens, summary?.cached_input_tokens].map((n) => toFiniteNumber(n) ?? 0),
    modelCount: named.length,
    hasUnspecifiedModels: named.length < all.length,
    models: named.slice(0, 3),
    trend: [],
    grain: period === "day" ? "hourly" : period === "total" ? "recent" : "daily",
  };
  // Use the model breakdown's denominator. A partial summary may cover different tokens.
  const total = all.reduce((sum, row) => sum + row.tokens, 0);
  const rest = total - result.models.reduce((sum, row) => sum + row.tokens, 0);
  if (rest > 0) {
    result.models.push({
      id: null, name: "", tokens: rest, percent: (rest * 100 / total).toFixed(1),
      remainder: true,
    });
  }
  if (!periodFrom || !periodTo || !trendRows.length) return result;

  if (period === "day") {
    // Desktop logs may contain two half-hour buckets per clock hour.
    const hours = Array<number>(24).fill(0);
    for (const row of trendRows) {
      if (row.future || row.missing || !row.hour?.startsWith(periodFrom + "T")) continue;
      const hour = Number(row.hour.slice(11, 13));
      if (Number.isInteger(hour) && hour >= 0 && hour < 24) {
        hours[hour] += Math.max(0, resolveDisplayTokens(row));
      }
    }
    const start = hours.findIndex((v) => v > 0);
    if (start < 0) return result;
    let last = hours.length - 1;
    while (hours[last] === 0) last--;
    result.trend = hours.slice(start, last + 1).map((tokens, i) => ({
      label: String(start + i).padStart(2, "0") + ":00", tokens,
    }));
    return result;
  }

  // Day keys describe local calendar dates; UTC arithmetic keeps DST out of the spacing.
  const end = Date.parse(today && today < periodTo ? today : periodTo);
  const start = Math.max(Date.parse(periodFrom), period === "total" ? end - 29 * DAY : -Infinity);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return result;
  const monthly = (end - start) / DAY >= 45;
  if (monthly) result.grain = "monthly";
  const byDate = new Map<string, number>();
  for (const row of trendRows) {
    if (!row?.day || row.future || row.missing) continue;
    const time = Date.parse(row.day);
    if (!(time >= start && time <= end)) continue;
    const key = monthly ? row.day.slice(0, 7) : row.day;
    const tokens = Math.max(0, resolveDisplayTokens(row, row.value ?? 0));
    byDate.set(key, (byDate.get(key) ?? 0) + tokens);
  }
  if (!byDate.size) return result;
  for (const date = new Date(start); date.getTime() <= end;) {
    const key = date.toISOString().slice(0, monthly ? 7 : 10);
    result.trend.push({
      label: (monthly ? key : key.slice(5)).replace("-", "."),
      tokens: byDate.get(key) ?? 0,
    });
    if (monthly) date.setUTCMonth(date.getUTCMonth() + 1, 1);
    else date.setUTCDate(date.getUTCDate() + 1);
  }
  return result;
}
