"use strict";

// Read-only quota windows for the MCP server. Mirrors the dashboard's
// PROVIDER_LIMIT_SPECS (dashboard/src/ui/dashboard/components/usage-limits-provider-specs.js)
// without pulling in browser copy helpers: each provider maps its raw limit
// row to the window list a user sees on the Limits page.

const HOUR = 3600;
const DAY = 86400;
const WEEK = 7 * DAY;

function windowList(spec, data) {
  return (spec.windows ? spec.windows(data || {}) : []).filter(Boolean);
}

const PROVIDER_WINDOWS = {
  claude: {
    windows(data) {
      const scoped = Array.isArray(data.weekly_scoped)
        ? data.weekly_scoped.map((w) => ({
          key: `scoped-${w.label}`,
          label: w.label,
          window: w,
          pctField: "utilization",
          resetField: "resets_at",
          windowSeconds: WEEK,
        }))
        : [];
      return [
        { key: "5h", label: "5h", window: data.five_hour, pctField: "utilization", resetField: "resets_at", windowSeconds: 5 * HOUR },
        { key: "7d", label: "Weekly", window: data.seven_day, pctField: "utilization", resetField: "resets_at", windowSeconds: WEEK },
        { key: "opus", label: "Opus", window: data.seven_day_opus, pctField: "utilization", resetField: "resets_at", windowSeconds: WEEK },
        ...scoped,
      ];
    },
  },
  codex: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "7d", label: "Weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
        { key: "credits", label: "Credits", window: data.credit_window },
        { key: "spark-5h", label: "Spark 5h", window: data.spark_primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "spark-7d", label: "Spark weekly", window: data.spark_secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  cursor: {
    windows(data) {
      return [
        { key: "plan", label: "Plan", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "auto", label: "Auto", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
        { key: "api", label: "API", window: data.tertiary_window, windowSecondsField: "limit_window_seconds" },
        { key: "grok-bot", label: "Grok Bot", window: data.quaternary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  gemini: {
    windows(data) {
      return [
        { key: "pro", label: "Gemini Pro", window: data.primary_window },
        { key: "flash", label: "Gemini Flash", window: data.secondary_window },
        { key: "lite", label: "Gemini Lite", window: data.tertiary_window },
      ];
    },
  },
  kimi: {
    windows(data) {
      return [
        { key: "weekly", label: "Weekly", window: data.primary_window, windowSeconds: WEEK },
        { key: "5h", label: "5h", window: data.secondary_window, windowSeconds: 5 * HOUR },
        { key: "total", label: "Total", window: data.tertiary_window },
      ];
    },
  },
  kiro: {
    windows(data) {
      return [
        { key: "month", label: "Monthly", window: data.primary_window },
        { key: "bonus", label: "Bonus", window: data.secondary_window },
      ];
    },
  },
  grok: {
    windows(data) {
      const period = typeof data.period_type === "string" ? data.period_type : null;
      if (period === "weekly") {
        return [
          { key: "week", label: "Weekly", window: data.primary_window, windowSeconds: WEEK },
          { key: "ondemand", label: "On-demand", window: data.secondary_window },
        ];
      }
      if (period === "daily") {
        return [
          { key: "day", label: "Daily", window: data.primary_window, windowSeconds: DAY },
          { key: "ondemand", label: "On-demand", window: data.secondary_window },
        ];
      }
      return [
        { key: "month", label: "Monthly", window: data.primary_window },
        { key: "ondemand", label: "On-demand", window: data.secondary_window },
      ];
    },
  },
  antigravity: {
    windows(data) {
      return [
        { key: "claude-5h", label: "Claude 5h", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
        { key: "claude-weekly", label: "Claude weekly", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "gemini-5h", label: "Gemini 5h", window: data.quaternary_window, windowSecondsField: "limit_window_seconds" },
        { key: "gemini-weekly", label: "Gemini weekly", window: data.tertiary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  copilot: {
    windows(data) {
      return [
        { key: "premium", label: "Premium", window: data.primary_window },
        { key: "chat", label: "Chat", window: data.secondary_window },
      ];
    },
  },
  zcode: {
    windows(data) {
      if (data.plan_kind === "coding-plan") {
        return [
          { key: "5h", label: "5h", window: data.primary_window },
          { key: "weekly", label: "Weekly", window: data.secondary_window },
          { key: "tools", label: "Tools", window: data.tertiary_window },
        ];
      }
      const labeled = Array.isArray(data.buckets)
        ? data.buckets.filter((b) => typeof b?.label === "string" && b.window)
        : [];
      if (labeled.length) {
        return labeled.map((b, index) => ({
          key: `bucket-${b.entitlement_id || index}`,
          label: b.label,
          window: b.window,
        }));
      }
      return [
        { key: "glm52", label: "GLM-5.2", window: data.primary_window },
        { key: "glm5t", label: "GLM-5-Turbo", window: data.secondary_window },
      ];
    },
  },
  opencodeGo: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window },
        { key: "weekly", label: "Weekly", window: data.secondary_window },
        { key: "monthly", label: "Monthly", window: data.tertiary_window },
      ];
    },
  },
  qoder: {
    windows(data) {
      return [
        { key: "credits", label: "Credits", window: dropEmptyCreditsWindow(data.primary_window) },
        { key: "addon", label: "Add-on credits", window: dropEmptyCreditsWindow(data.tertiary_window) },
        { key: "ultimate", label: "Ultimate", window: data.secondary_window },
      ];
    },
  },
  qoderCn: {
    windows(data) {
      return [
        { key: "credits", label: "Credits", window: dropEmptyCreditsWindow(data.primary_window) },
        { key: "addon", label: "Add-on credits", window: dropEmptyCreditsWindow(data.tertiary_window) },
        { key: "ultimate", label: "Ultimate", window: data.secondary_window },
      ];
    },
  },
  codingPlan: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window },
        { key: "weekly", label: "Weekly", window: data.secondary_window },
        { key: "monthly", label: "Monthly", window: data.tertiary_window },
      ];
    },
  },
  commandCode: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window },
        { key: "weekly", label: "Weekly", window: data.secondary_window },
        { key: "monthly", label: "Monthly", window: data.tertiary_window },
      ];
    },
  },
  openkodo: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window, timeKind: "expiry" },
        { key: "weekly", label: "Weekly", window: data.secondary_window, timeKind: "expiry" },
        { key: "monthly", label: "Monthly", window: data.tertiary_window },
      ];
    },
  },
  agentPlan: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window },
        { key: "weekly", label: "Weekly", window: data.secondary_window },
        { key: "monthly", label: "Monthly", window: data.tertiary_window },
      ];
    },
  },
  devin: {
    windows(data) {
      return [
        { key: "daily", label: "Daily", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", label: "Weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  workbuddy: {
    windows(data) {
      return [
        { key: "plan", label: "Plan credits", window: data.primary_window },
        { key: "addon", label: "Add-on credits", window: data.secondary_window },
      ];
    },
  },
  workbuddyAi: {
    windows(data) {
      return PROVIDER_WINDOWS.workbuddy.windows(data);
    },
  },
  customCredits: {
    windows(data) {
      return [
        { key: "daily", label: "Daily", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", label: "Weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
        { key: "monthly", label: "Monthly", window: data.tertiary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  deepseek: {
    windows() {
      return [];
    },
  },
  muse: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: data.primary_window, windowSecondsField: "limit_window_seconds" },
        { key: "weekly", label: "Weekly", window: data.secondary_window, windowSecondsField: "limit_window_seconds" },
      ];
    },
  },
  doubao: {
    windows(data) {
      return [
        { key: "5h", label: "5h", window: dropEmptyCreditsWindow(data.primary_window), windowSeconds: 5 * HOUR },
        { key: "7d", label: "7d", window: dropEmptyCreditsWindow(data.secondary_window), windowSeconds: WEEK },
        { key: "monthly", label: "Monthly", window: dropEmptyCreditsWindow(data.tertiary_window) },
        { key: "credits", label: "Credits", window: dropEmptyCreditsWindow(data.credit_window) },
      ];
    },
  },
};

function dropEmptyCreditsWindow(window) {
  if (!window) return null;
  if (Number(window.limit_credits) === 0) return null;
  return window;
}

function parseResetAt(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, value));
}

/**
 * One normalized pool window. Everything is optional except used_percent:
 * the limit page uses percentages, while dollar/credit pools also carry exact
 * amounts (openkodo usd, commandCode credits).
 */
function normalizeQuotaWindow(provider, spec, data) {
  const raw = spec.window;
  if (!raw || typeof raw !== "object") return null;
  const pctField = spec.pctField || "used_percent";
  const resetField = spec.resetField || "reset_at";
  const usedCredits = numberOrNull(raw.used_credits);
  const limitCredits = numberOrNull(raw.limit_credits);
  const remainingCredits = numberOrNull(raw.remaining_credits);
  const remainingPercentField = numberOrNull(raw.remaining_percent);
  let usedPercent = numberOrNull(raw[pctField]);
  if (usedPercent === null && usedCredits !== null && limitCredits > 0) {
    usedPercent = (usedCredits / limitCredits) * 100;
  }
  if (usedPercent === null && remainingPercentField !== null) {
    usedPercent = 100 - remainingPercentField;
  }
  if (usedPercent === null) return null;
  usedPercent = clampPercent(usedPercent);
  // Qoder's producer may force used_percent to 100 for an exhausted paid plan
  // while the credit amounts still say 20/100. When both amounts are present,
  // derive the bar from them so used_percent and remaining_percent agree; the
  // exhaustion flag is reported separately as quota_exceeded on the provider.
  if ((provider === "qoder" || provider === "qoderCn")
    && usedCredits !== null && limitCredits > 0) {
    usedPercent = clampPercent((usedCredits / limitCredits) * 100);
  }

  let remainingPercent;
  if (remainingPercentField !== null) remainingPercent = clampPercent(remainingPercentField);
  else if (usedCredits !== null && limitCredits > 0) remainingPercent = clampPercent(100 * (1 - usedCredits / limitCredits));
  else remainingPercent = clampPercent(100 - usedPercent);

  let used = usedCredits;
  let limit = limitCredits;
  let remaining = remainingCredits;
  if (used === null && limit !== null && remaining !== null) used = Math.max(0, limit - remaining);
  if (remaining === null && limit !== null && used !== null) remaining = Math.max(0, limit - used);
  if (used === null && limit !== null && remainingPercent !== null) used = (limit * (100 - remainingPercent)) / 100;

  const windowSecondsRaw = spec.windowSeconds
    ?? (spec.windowSecondsField ? numberOrNull(raw[spec.windowSecondsField]) : null);
  const windowSeconds = windowSecondsRaw === null ? null : windowSecondsRaw;

  return {
    id: `${provider}:${spec.key}`,
    key: spec.key,
    label: spec.label || spec.key,
    used_percent: Number(usedPercent.toFixed(4)),
    remaining_percent: Number(remainingPercent.toFixed(4)),
    used: used === null ? null : Number(used.toFixed(6)),
    limit: limit === null ? null : Number(limit.toFixed(6)),
    remaining: remaining === null ? null : Number(remaining.toFixed(6)),
    unit: typeof raw.unit === "string" ? raw.unit : (used !== null || limit !== null ? "credits" : null),
    reset_at: parseResetAt(raw[resetField]),
    window_seconds: windowSeconds,
    ...(spec.timeKind ? { time_kind: spec.timeKind } : {}),
  };
}

function providerUpdatedAt(data) {
  const candidates = [
    data.provenance?.captured_at,
    data.cached_at,
    typeof data.fetched_at === "string" ? data.fetched_at : null,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate) {
      const ms = Date.parse(candidate);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
  }
  return null;
}

const MANUAL_PROVIDERS = Object.freeze(["muse", "chatgpt", "dots"]);

function manualPoolRow(provider, entry) {
  const remaining = numberOrNull(entry.remaining);
  const limit = numberOrNull(entry.limit);
  const used = numberOrNull(entry.used) ?? (remaining !== null && limit !== null ? Math.max(0, limit - remaining) : null);
  const usedPercent = used !== null && limit > 0
    ? clampPercent((used / limit) * 100)
    : (remaining !== null && limit > 0 ? clampPercent(100 - (remaining / limit) * 100) : null);
  return {
    provider,
    status: "manual",
    source: "manual",
    plan: entry.plan_label || null,
    error: null,
    updated_at: entry.captured_at || null,
    stale: null,
    pools: [{
      id: `${provider}:manual`,
      key: "manual",
      label: entry.plan_label || "Manual reading",
      used_percent: usedPercent === null ? null : Number(usedPercent.toFixed(4)),
      remaining_percent: usedPercent === null ? null : Number(clampPercent(100 - usedPercent).toFixed(4)),
      used: used === null ? null : Number(used.toFixed(6)),
      limit: limit === null ? null : Number(limit.toFixed(6)),
      remaining: remaining === null ? null : Number(remaining.toFixed(6)),
      unit: entry.unit || null,
      reset_at: parseResetAt(entry.reset_at),
      captured_at: entry.captured_at || null,
      ...(entry.note ? { note: entry.note } : {}),
    }],
  };
}

/**
 * Turn the raw getUsageLimits() snapshot plus manual readings into one stable,
 * agent-friendly list. Every provider gets an explicit status so "no data" is
 * never confused with "zero remaining".
 */
function buildLimitsPayload(snapshot, manualEntries = {}, { nowMs = Date.now() } = {}) {
  const rowsByProvider = new Map();
  for (const provider of Object.keys(PROVIDER_WINDOWS)) {
    const data = snapshot?.[provider];
    if (!data || typeof data !== "object") continue;
    if (data.configured !== true) continue;
    const row = (provider === "qoder" || provider === "qoderCn")
      && data.organization_quota === true && data.primary_window
      ? { ...data, primary_window: { ...data.primary_window, reset_at: null } }
      : data;
    const pools = windowList(PROVIDER_WINDOWS[provider], row)
      .map((spec) => normalizeQuotaWindow(provider, spec, row))
      .filter(Boolean);
    let status = "ok";
    if (data.error && pools.length === 0) status = "error";
    else if (data.error && pools.length > 0) status = "stale";
    else if (pools.length === 0) status = "no_windows";
    const updatedAt = providerUpdatedAt(data);
    const stale = Boolean(data.error || data.stale || data.cached || data.provenance?.stale);
    rowsByProvider.set(provider, {
      provider,
      status,
      source: data.provenance?.source || (data.error ? "error" : "provider"),
      plan: data.plan_label || data.plan_type || null,
      error: data.error || null,
      updated_at: updatedAt,
      stale,
      ...(typeof data.quota_exceeded === "boolean" ? { quota_exceeded: data.quota_exceeded } : {}),
      ...(status === "error" && data.auth_action_required ? { auth_action_required: data.auth_action_required } : {}),
      pools,
    });
  }
  // A manual reading fills in a provider the live poll cannot reach at all.
  // Muse has live `muse usage --json` support, so its manual reading is only a
  // fallback when no usable live row exists; ChatGPT and Dots publish no local
  // quota and rely on manual entries. When the live poll errored, keep the
  // manual row and report the live error alongside it.
  for (const [provider, entry] of Object.entries(manualEntries || {})) {
    if (!entry || typeof entry !== "object") continue;
    const live = rowsByProvider.get(provider);
    if (live && live.status === "ok" && live.pools.length > 0) continue;
    if (live) {
      live.manual_pools = manualPoolRow(provider, entry).pools;
      if (!live.plan && entry.plan_label) live.plan = entry.plan_label;
      live.status = "manual";
      continue;
    }
    rowsByProvider.set(provider, manualPoolRow(provider, entry));
  }
  const rows = [...rowsByProvider.values()];
  return {
    fetched_at: new Date(nowMs).toISOString(),
    providers: rows,
  };
}

module.exports = {
  PROVIDER_WINDOWS,
  MANUAL_PROVIDERS,
  normalizeQuotaWindow,
  buildLimitsPayload,
  parseResetAt,
};
