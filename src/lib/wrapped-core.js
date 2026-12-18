"use strict";

// Shared by the local queue reader and account reports in the dashboard.
// Keep this module browser-safe. Local normalization and prices stay in the CLI.
const catalog = require("./wrapped/catalog.json");
const { awardStrings } = require("./wrapped/award-copy");

function isFiniteNumber(n) {
  return typeof n === "number" && Number.isFinite(n);
}

function safeInt(n) {
  return isFiniteNumber(n) && n > 0 ? n : 0;
}

function rowTokens(row) {
  return isFiniteNumber(row.billable_total_tokens)
    ? row.billable_total_tokens
    : isFiniteNumber(row.total_tokens)
    ? row.total_tokens
    : 0;
}

function topByValue(map, n) {
  return Array.from(map.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, n);
}

// Shared with the achievement catalog so its explanations follow the film.
const annualThresholds = Object.freeze({
  totalTokens: 50_000_000_000,
  nightStart: 22,
  nightEnd: 5,
  nightShare: 0.32,
  sources: 5,
  streakDays: 30,
  reasoningShare: 0.03,
  cacheHitRatio: 0.75,
  weekendShare: 0.32,
  activeDays: 100,
  models: 8,
});
const nightStart = String(annualThresholds.nightStart).padStart(2, "0") + ":00";
const nightEnd = String(annualThresholds.nightEnd).padStart(2, "0") + ":00";

function derivePersona({
  totalTokens,
  sourceCount,
  modelCount,
  activeDays,
  longestStreakDays,
  cacheHitRatio,
  reasoningTokens,
  nightOwlShare,
  weekendShare,
}) {
  // One editorial title for this year's local film, independent of the account
  // achievement tiers. The same facts drive the title, engraving and PNG.
  function award(id, values, variant = "") {
    const reasons = awardStrings("reason." + id + variant, values);
    return {
      id, ...catalog[id], titles: awardStrings("title." + id), reasons,
      subtitle_zh: reasons["zh-CN"], subtitle_en: reasons.en,
    };
  }
  if (totalTokens >= annualThresholds.totalTokens) {
    return award("token_titan", { volume: totalTokens });
  }
  if (nightOwlShare >= annualThresholds.nightShare) {
    return award("night_architect", { share: nightOwlShare, start: nightStart, end: nightEnd });
  }
  if (sourceCount >= annualThresholds.sources) {
    return award("polyglot_conductor", { tools: sourceCount, models: modelCount }, modelCount === 1 ? ".one" : "");
  }
  if (longestStreakDays >= annualThresholds.streakDays) {
    return award("relentless_builder", { days: longestStreakDays });
  }
  const reasoningShare = reasoningTokens / Math.max(1, totalTokens);
  if (reasoningShare >= annualThresholds.reasoningShare) {
    return award("deep_thinker", { share: reasoningShare });
  }
  if (cacheHitRatio >= annualThresholds.cacheHitRatio) {
    return award("cache_whisperer", { share: cacheHitRatio });
  }
  if (weekendShare >= annualThresholds.weekendShare) {
    return award("weekend_alchemist", { share: weekendShare });
  }
  if (activeDays >= annualThresholds.activeDays || modelCount >= annualThresholds.models) {
    if (modelCount < 2) return award("frontier_explorer", { days: activeDays }, ".days");
    return award("frontier_explorer", { days: activeDays, models: modelCount }, activeDays === 1 ? ".day" : "");
  }
  return award("flow_crafter", { days: activeDays }, activeDays === 1 ? ".one" : "");
}

function summarizeWrappedYear({
  year, availableYears, tzOffsetMinutes, personaOnly = false,
  usageRows, modelRows = usageRows, hourly, costOf, savingsOf,
}) {
  const sourceStats = new Map();
  const modelStats = new Map();
  const dayStats = new Map();
  const hourStats = hourly ?? Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    tokens: 0,
    conversations: 0,
  }));
  const weekdayStats = Array.from({ length: 7 }, (_, wd) => ({
    weekday: wd,
    tokens: 0,
    conversations: 0,
    daysSet: new Set(),
  }));
  const monthStats = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    key: `${year}-${String(idx + 1).padStart(2, "0")}`,
    tokens: 0,
    conversations: 0,
    cost_usd: 0,
    daysSet: new Set(),
    bySource: new Map(),
    byModel: new Map(),
  }));
  let totalTokens = 0;
  let totalConvs = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  let totalCacheCreate = 0;
  let totalReasoning = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  let earliest = null;
  let latest = null;

  function addModel(row, t, conv, costUsd) {
    if (row.source) {
      let s = sourceStats.get(row.source);
      if (!s) {
        s = { source: row.source, tokens: 0, conversations: 0, cost_usd: 0, models: new Set() };
        sourceStats.set(row.source, s);
      }
      s.tokens += t;
      s.conversations += conv;
      s.cost_usd += costUsd;
      if (row.model) s.models.add(row.model);
    }

    if (row.model) {
      let m = modelStats.get(row.model);
      if (!m) {
        m = { model: row.model, tokens: 0, conversations: 0, cost_usd: 0, bySource: new Map() };
        modelStats.set(row.model, m);
      }
      m.tokens += t;
      m.conversations += conv;
      m.cost_usd += costUsd;
      if (row.source) {
        m.bySource.set(row.source, (m.bySource.get(row.source) || 0) + t);
      }
    }
  }

  // Account daily buckets and per-model counts are independent views of
  // the same usage. Only the calendar contributes to the year total.
  if (modelRows !== usageRows) {
    for (const { row } of modelRows) {
      addModel(row, rowTokens(row), safeInt(row.conversation_count), costOf(row));
    }
  }

  for (const { row, parts } of usageRows) {
    const t = rowTokens(row);
    const conv = isFiniteNumber(row.conversation_count) ? row.conversation_count : 0;
    const inp = safeInt(row.input_tokens);
    const out = safeInt(row.output_tokens);
    const cached = safeInt(row.cached_input_tokens);
    const cacheCreate = safeInt(row.cache_creation_input_tokens);
    const reasoning = safeInt(row.reasoning_output_tokens);

    const costUsd = costOf(row);
    const cacheSaved = savingsOf?.(row, costUsd) ?? 0;

    totalTokens += t;
    totalConvs += conv;
    totalInput += inp;
    totalOutput += out;
    totalCached += cached;
    totalCacheCreate += cacheCreate;
    totalReasoning += reasoning;
    totalCostUsd += costUsd;
    totalCacheSavedUsd += cacheSaved;

    if (modelRows === usageRows) addModel(row, t, conv, costUsd);

    if (parts.day) {
      let d = dayStats.get(parts.day);
      if (!d) {
        d = {
          day: parts.day,
          tokens: 0,
          conversations: 0,
          cost_usd: 0,
          bySource: new Map(),
          byModel: new Map(),
        };
        dayStats.set(parts.day, d);
      }
      d.tokens += t;
      d.conversations += conv;
      d.cost_usd += costUsd;
      if (row.source) d.bySource.set(row.source, (d.bySource.get(row.source) || 0) + t);
      if (row.model) d.byModel.set(row.model, (d.byModel.get(row.model) || 0) + t);
    }

    if (parts.hour != null && parts.hour >= 0 && parts.hour < 24) {
      hourStats[parts.hour].tokens += t;
      hourStats[parts.hour].conversations += conv;
    }

    if (parts.weekday != null && parts.weekday >= 0 && parts.weekday < 7) {
      const w = weekdayStats[parts.weekday];
      w.tokens += t;
      w.conversations += conv;
      if (parts.day && t > 0) w.daysSet.add(parts.day);
    }

    if (!personaOnly && parts.month >= 1 && parts.month <= 12) {
      const mo = monthStats[parts.month - 1];
      mo.tokens += t;
      mo.conversations += conv;
      mo.cost_usd += costUsd;
      if (parts.day && t > 0) mo.daysSet.add(parts.day);
      if (row.source) mo.bySource.set(row.source, (mo.bySource.get(row.source) || 0) + t);
      if (row.model) mo.byModel.set(row.model, (mo.byModel.get(row.model) || 0) + t);
    }

    if (modelRows !== usageRows && row.models) {
      const day = dayStats.get(parts.day);
      const month = monthStats[parts.month - 1];
      for (const [name, tokens] of Object.entries(row.models)) {
        day.byModel.set(name, tokens);
        month.byModel.set(name, (month.byModel.get(name) || 0) + tokens);
      }
    }

    if (row.hour_start) {
      if (!earliest || row.hour_start < earliest) earliest = row.hour_start;
      if (!latest || row.hour_start > latest) latest = row.hour_start;
    }
  }

  // Some zero-token snapshots still record conversations. Keep their counts
  // above, but don't let a zero-volume day extend a token activity streak.
  const activeDays = Array.from(dayStats.keys()).filter((day) => dayStats.get(day).tokens > 0).sort();
  let longestStreak = { days: 0, from: null, to: null };
  if (activeDays.length > 0) {
    let runStart = activeDays[0];
    let runPrev = activeDays[0];
    let runLen = 1;
    const stepDay = (iso, delta) => {
      const dt = new Date(iso + "T00:00:00Z");
      dt.setUTCDate(dt.getUTCDate() + delta);
      return dt.toISOString().slice(0, 10);
    };
    longestStreak = { days: 1, from: runStart, to: runStart };
    for (let i = 1; i < activeDays.length; i++) {
      const day = activeDays[i];
      if (day === stepDay(runPrev, 1)) {
        runLen++;
        runPrev = day;
      } else {
        runStart = day;
        runPrev = day;
        runLen = 1;
      }
      if (runLen > longestStreak.days) {
        longestStreak = { days: runLen, from: runStart, to: runPrev };
      }
    }
  }

  const totalAllInput = totalInput + totalCached + totalCacheCreate;
  const cacheHitRatio = totalAllInput > 0 ? totalCached / totalAllInput : 0;

  let nightTokens = 0;
  for (const { hour, tokens } of hourStats) {
    if (hour >= annualThresholds.nightStart || hour < annualThresholds.nightEnd) nightTokens += tokens;
  }
  const nightOwlShare = hourStats.length ? (totalTokens > 0 ? nightTokens / totalTokens : 0) : null;
  const weekendTokens = weekdayStats[0].tokens + weekdayStats[6].tokens;
  const weekendShare = totalTokens > 0 ? weekendTokens / totalTokens : 0;

  const basePersona = derivePersona({
    totalTokens,
    sourceCount: sourceStats.size,
    modelCount: modelStats.size,
    activeDays: activeDays.length,
    longestStreakDays: longestStreak.days,
    cacheHitRatio,
    reasoningTokens: totalReasoning,
    nightOwlShare,
    weekendShare,
  });
  if (personaOnly) {
    return { year, persona: basePersona, tokens: totalTokens, active_days: activeDays.length, conversations: totalConvs };
  }

  // Peak hour-of-day.
  let peakHour = null;
  for (const h of hourStats) {
    if (h.tokens > 0 && (!peakHour || h.tokens > peakHour.tokens)) {
      peakHour = { hour: h.hour, tokens: h.tokens };
    }
  }

  // Busiest weekday.
  const weekday = weekdayStats.map((w) => ({
    weekday: w.weekday,
    tokens: w.tokens,
    conversations: w.conversations,
    active_days: w.daysSet.size,
  }));
  let busiestWeekday = null;
  for (const w of weekday) {
    if (w.tokens > 0 && (!busiestWeekday || w.tokens > busiestWeekday.tokens)) {
      busiestWeekday = { weekday: w.weekday, tokens: w.tokens };
    }
  }

  const topSources = Array.from(sourceStats.values())
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 10)
    .map((s) => ({
      source: s.source,
      tokens: s.tokens,
      share: totalTokens > 0 ? s.tokens / totalTokens : 0,
      conversations: s.conversations,
      cost_usd: Number(s.cost_usd.toFixed(2)),
      models_count: s.models.size,
    }));

  const topModels = Array.from(modelStats.values())
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 10)
    .map((m) => {
      const primary = topByValue(m.bySource, 1)[0];
      return {
        model: m.model,
        tokens: m.tokens,
        share: totalTokens > 0 ? m.tokens / totalTokens : 0,
        conversations: m.conversations,
        cost_usd: Number(m.cost_usd.toFixed(2)),
        primary_source: primary ? primary[0] : null,
      };
    });

  const topDays = activeDays.map((day) => dayStats.get(day))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 10)
    .map((d) => {
      const ts = topByValue(d.bySource, 1)[0];
      const tm = topByValue(d.byModel, 1)[0];
      return {
        day: d.day,
        tokens: d.tokens,
        conversations: d.conversations,
        cost_usd: Number(d.cost_usd.toFixed(2)),
        top_source: ts ? ts[0] : null,
        top_model: tm ? tm[0] : null,
      };
    });

  const monthly = monthStats.map((mo) => {
    const ts = topByValue(mo.bySource, 1)[0];
    const tm = topByValue(mo.byModel, 1)[0];
    return {
      month: mo.month,
      key: mo.key,
      tokens: mo.tokens,
      conversations: mo.conversations,
      cost_usd: Number(mo.cost_usd.toFixed(2)),
      active_days: mo.daysSet.size,
      top_source: ts ? ts[0] : null,
      top_model: tm ? tm[0] : null,
    };
  });

  const daily = activeDays.map((day) => {
    const d = dayStats.get(day);
    return {
      day,
      tokens: d.tokens,
      conversations: d.conversations,
      cost_usd: Number(d.cost_usd.toFixed(2)),
    };
  });

  // Fold each axis independently after ranking. null means other or unknown,
  // so the 6 x 6 diagram preserves every token even with missing attribution.
  const flowMap = new Map(topSources.slice(0, 5).map(({ source }) => [source, new Map()]));
  flowMap.set(null, new Map());
  const topModelSet = new Set(topModels.slice(0, 5).map(({ model }) => model));
  for (const { row } of modelRows) {
    const tokens = rowTokens(row);
    if (tokens <= 0) continue;
    const byModel = flowMap.get(row.source) || flowMap.get(null);
    const model = topModelSet.has(row.model) ? row.model : null;
    byModel.set(model, (byModel.get(model) || 0) + tokens);
  }
  const flows = [];
  for (const [source, byModel] of flowMap) {
    for (const [model, tokens] of byModel) {
      flows.push({ source, model, tokens, share: tokens / totalTokens });
    }
  }
  flows.sort((a, b) => b.tokens - a.tokens);

  const persona = {
    ...basePersona,
    metrics: {
      night_owl_share: nightOwlShare == null ? null : Number(nightOwlShare.toFixed(4)),
      weekend_share: Number(weekendShare.toFixed(4)),
      cache_hit_ratio: Number(cacheHitRatio.toFixed(4)),
      multi_tool_count: sourceStats.size,
      avg_daily_tokens: activeDays.length > 0 ? Math.round(totalTokens / activeDays.length) : 0,
    },
  };

  // Highlights — short, share-friendly one-liners derived from the numbers.
  const highlights = [];
  if (topModels.length > 0) {
    const m = topModels[0];
    highlights.push(`${m.model} powered ${(m.share * 100).toFixed(0)}% of your year.`);
  }
  if (topDays.length > 0) {
    const d = topDays[0];
    highlights.push(`Your busiest day was ${d.day} (${formatCompact(d.tokens)} tokens).`);
  }
  if (peakHour) {
    const tzLabel = tzOffsetMinutes === 0
      ? "UTC"
      : `UTC${tzOffsetMinutes > 0 ? "+" : ""}${tzOffsetMinutes / 60}`;
    highlights.push(`You hit peak flow around ${String(peakHour.hour).padStart(2, "0")}:00 ${tzLabel}.`);
  }
  if (longestStreak.days >= 2) {
    highlights.push(`Longest streak: ${longestStreak.days} consecutive days of coding with AI.`);
  }
  if (sourceStats.size >= 4) {
    highlights.push(`You touched ${sourceStats.size} different AI tools — that's range.`);
  }

  return {
    year,
    tz_offset_minutes: tzOffsetMinutes,
    available_years: availableYears,
    range: { from: earliest, to: latest },
    totals: {
      tokens: totalTokens,
      conversations: totalConvs,
      sources: sourceStats.size,
      models: modelStats.size,
      active_days: activeDays.length,
      input_tokens: totalInput,
      output_tokens: totalOutput,
      cached_input_tokens: totalCached,
      cache_creation_input_tokens: totalCacheCreate,
      reasoning_output_tokens: totalReasoning,
      estimated_cost_usd: Number(totalCostUsd.toFixed(2)),
      cache_saved_usd: Number(totalCacheSavedUsd.toFixed(2)),
      cache_hit_ratio: Number(cacheHitRatio.toFixed(4)),
    },
    top: { sources: topSources, models: topModels, days: topDays },
    monthly,
    weekday,
    busiest_weekday: busiestWeekday,
    hourly: hourStats,
    daily,
    flows,
    peak_hour: peakHour,
    longest_streak: longestStreak,
    persona: usageRows.length ? persona : null,
    highlights,
  };
}

function formatCompact(n) {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1e12) return (n / 1e12).toFixed(2).replace(/\.?0+$/, "") + "T";
  if (abs >= 1e9) return (n / 1e9).toFixed(2).replace(/\.?0+$/, "") + "B";
  if (abs >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (abs >= 1e3) return (n / 1e3).toFixed(2).replace(/\.?0+$/, "") + "K";
  return String(Math.round(n));
}

module.exports = { annualThresholds, nightStart, nightEnd, formatCompact, safeInt, summarizeWrappedYear };
