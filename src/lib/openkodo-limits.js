// OpenKodo subscription usage limits.
//
// Data source (authoritative, mirrors the `openkodo` CLI's own usage overlay
// and the documented plugin quota API):
//
//   GET https://api.openkodo.dev/api/plugin/usage
//   Authorization: Bearer ok_live_...
//
// The payload reports micro-USD integers (api_version 1):
//
//   credits_per_5h_micros / cost_5h_micros / oldest_5h
//   credits_per_week_micros / cost_7d_micros / oldest_7d
//   credits_included_micros / credits_remaining_micros / period_end
//   usage: { requests, input_tokens, output_tokens, cached_tokens,
//            cost_micros, cache_hit_pct }
//
// The 5h and 7d caps are rolling windows: they do not hard-reset. What the API
// exposes is `oldest_5h` / `oldest_7d` (the oldest charge still inside the
// window), so `oldest + window` is the instant that charge ages out — when
// usage starts falling. The panel renders those rows as an expiry, not a
// reset. The plan-month window is a real quota period: it renews at
// `period_end` and is derived as `included - remaining` over `included`.
//
// Auth resolution: `OPENKODO_API_KEY` wins, then a key saved from
// TokenTracker's Limits panel (provider-api-key-store.js), then the `api_key`
// field of the openkodo CLI's own config file (written by `ok auth login`).
// The panel store is preferred over the CLI file because saving a key there is
// an explicit user action while the CLI file can belong to a stale session. No
// key -> `{ configured: false }` so the Limits panel hides the row instead of
// erroring.
//
// Missing numbers stay unknown (`null` window) instead of becoming 0%: a
// provider that reports no cap has no quota reading, and a 0/0 bar would claim
// a full bar of headroom that does not exist.

const fs = require("node:fs");
const path = require("node:path");
const { readStoredApiKey } = require("./provider-api-key-store");

const OPENKODO_API_BASE_URL = "https://api.openkodo.dev";
const OPENKODO_API_KEY_ENV = "OPENKODO_API_KEY";
const OPENKODO_BASE_URL_ENV = "OPENKODO_BASE_URL";
const OPENKODO_USAGE_PATH = "/api/plugin/usage";
const OPENKODO_PROVIDER_ID = "openkodo";
const OPENKODO_CONFIG_DIRNAME = "openkodo";
const OPENKODO_CONFIG_FILENAME = "config.json";
// Both file names are probed in every candidate directory: `config.json` is the
// CLI's settings file, `auth.json` is what older builds wrote for the login.
const OPENKODO_CONFIG_FILENAMES = [OPENKODO_CONFIG_FILENAME, "auth.json"];

// Rolling window lengths are plan-independent (5h + 7d), mirroring the CLI's
// own window math.
const OPENKODO_SESSION_WINDOW_SECONDS = 5 * 60 * 60;
const OPENKODO_WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

// Every amount in the usage payload is an integer micro-USD value.
const OPENKODO_MICROS_PER_UNIT = 1_000_000;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// Explicit `home`/env only — never os.homedir() — so a synthetic test env (no
// home, no HOME) discovers nothing and tests stay isolated from the
// developer's real openkodo config.
function resolveOpenkodoHome({ home, env = process.env } = {}) {
  if (isNonEmptyString(home)) return home.trim();
  const envHome = env && typeof env === "object" ? env.HOME : null;
  if (isNonEmptyString(envHome)) return envHome.trim();
  return null;
}

// The openkodo CLI keeps its login in a per-OS config directory, and older or
// portable installs use a dot-directory in the home folder. Rather than
// guessing one path, probe the documented set and take the first readable file
// that carries a key. Files are JSON (`config.json`, `auth.json`).
function resolveOpenkodoConfigCandidates({
  home,
  env = process.env,
  platform = process.platform,
} = {}) {
  const envObject = env && typeof env === "object" ? env : {};
  const dirs = [];
  if (platform === "win32") {
    if (isNonEmptyString(envObject.APPDATA)) {
      dirs.push(path.join(envObject.APPDATA.trim(), OPENKODO_CONFIG_DIRNAME));
    }
    if (isNonEmptyString(envObject.LOCALAPPDATA)) {
      dirs.push(path.join(envObject.LOCALAPPDATA.trim(), OPENKODO_CONFIG_DIRNAME));
    }
  } else if (platform === "darwin") {
    const dir = resolveOpenkodoHome({ home, env });
    if (dir) dirs.push(path.join(dir, "Library", "Application Support", OPENKODO_CONFIG_DIRNAME));
  } else {
    if (isNonEmptyString(envObject.XDG_CONFIG_HOME)) {
      dirs.push(path.join(envObject.XDG_CONFIG_HOME.trim(), OPENKODO_CONFIG_DIRNAME));
    }
    const dir = resolveOpenkodoHome({ home, env });
    if (dir) dirs.push(path.join(dir, ".config", OPENKODO_CONFIG_DIRNAME));
  }
  const homeDir = resolveOpenkodoHome({ home, env });
  if (homeDir) {
    // Dot-directory installs: `~/.openkodo` (current CLI) and `~/.ok` (legacy).
    dirs.push(path.join(homeDir, `.${OPENKODO_CONFIG_DIRNAME}`));
    dirs.push(path.join(homeDir, ".ok"));
  }
  const seen = new Set();
  const candidates = [];
  for (const dir of dirs) {
    for (const filename of OPENKODO_CONFIG_FILENAMES) {
      const candidate = path.join(dir, filename);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

// Primary location, kept for callers that only need one path (docs, tests).
function resolveOpenkodoConfigPath(opts = {}) {
  const [first] = resolveOpenkodoConfigCandidates(opts);
  return first ?? null;
}

function readOpenkodoConfig({ home, env = process.env, platform = process.platform } = {}) {
  for (const configPath of resolveOpenkodoConfigCandidates({ home, env, platform })) {
    let raw;
    try {
      raw = fs.readFileSync(configPath, "utf8");
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object") return parsed;
  }
  return null;
}

function readOpenkodoCredential({
  home,
  trackerDir,
  env = process.env,
  platform = process.platform,
} = {}) {
  // Read the CLI config first: its `base_url` applies to every key source (a
  // self-hosted user may save a key in the panel and still target their own
  // origin), while the key itself follows the precedence documented above.
  const config = readOpenkodoConfig({ home, env, platform });
  const configBaseUrl = isNonEmptyString(config?.base_url) ? config.base_url.trim() : null;
  const configKey = isNonEmptyString(config?.api_key)
    ? config.api_key.trim()
    : isNonEmptyString(config?.apiKey)
      ? config.apiKey.trim()
      : null;

  const fromEnv = env && typeof env === "object" ? env[OPENKODO_API_KEY_ENV] : null;
  if (isNonEmptyString(fromEnv)) {
    return { apiKey: fromEnv.trim(), source: "env", baseUrl: configBaseUrl };
  }
  const stored = readStoredApiKey({ provider: OPENKODO_PROVIDER_ID, trackerDir, home });
  if (stored) return { apiKey: stored, source: "stored", baseUrl: configBaseUrl };
  if (!config) return { apiKey: null, source: "none", baseUrl: null };
  return {
    apiKey: configKey,
    source: configKey ? "cli" : "none",
    baseUrl: configBaseUrl,
  };
}

function readOpenkodoApiKey(opts = {}) {
  return readOpenkodoCredential(opts).apiKey;
}

// The origin is resolved separately from the key so a self-hosted `base_url`
// in the CLI config still applies when the key comes from the panel store.
function readOpenkodoBaseUrl(opts = {}) {
  return readOpenkodoCredential(opts).baseUrl;
}

function normalizeResetAt(value) {
  if (value === null || value === undefined || value === "") return null;
  if (
    typeof value === "number" ||
    /^\d+(?:\.\d+)?$/.test(String(value).trim())
  ) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const milliseconds = raw > 10_000_000_000 ? raw : raw * 1000;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  if (value <= 0) return 0;
  if (value >= 100) return 100;
  return value;
}

// Micro-USD integers arrive as numbers, but a server change to numeric strings
// must not turn a real reading into "unknown".
function readMicros(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function microsToUnits(micros) {
  if (!Number.isFinite(micros)) return null;
  return micros / OPENKODO_MICROS_PER_UNIT;
}

// `oldest_*` marks the first request still inside a rolling window. Adding the
// window length gives the instant that request leaves the window — the CLI's
// "frees up in" time. A timestamp already in the past frees nothing.
function rollingExpiryIso(oldest, windowSeconds, nowMs) {
  const base = normalizeResetAt(oldest);
  if (!base) return null;
  const expiryMs = Date.parse(base) + windowSeconds * 1000;
  if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) return null;
  return new Date(expiryMs).toISOString();
}

function buildOpenkodoWindow({ usedMicros, capMicros, resetAt }) {
  const used = readMicros(usedMicros);
  const cap = readMicros(capMicros);
  // Missing or zero caps have no quota to read: unknown, never "0% used".
  if (used === null || cap === null || cap <= 0) return null;
  const pct = clampPercent((used / cap) * 100);
  if (pct === null) return null;
  const remaining = Math.max(0, cap - used);
  return {
    used_percent: pct,
    reset_at: typeof resetAt === "string" && resetAt ? resetAt : null,
    used_credits: microsToUnits(used),
    limit_credits: microsToUnits(cap),
    remaining_credits: microsToUnits(remaining),
    unit: "usd",
  };
}

// Pure normalizer for the `/api/plugin/usage` payload. Returns
// `{ primary_window, secondary_window, tertiary_window, usage }` or throws when
// the payload carries no recognizable quota fields at all (a schema change the
// panel should not silently render as "all clear").
function normalizeOpenkodoUsage(payload, { nowMs = Date.now() } = {}) {
  if (!payload || typeof payload !== "object") {
    throw new Error("OpenKodo usage response was not an object.");
  }
  const read = (key) => payload[key];
  const quotaFields = [
    "credits_per_5h_micros",
    "cost_5h_micros",
    "credits_per_week_micros",
    "cost_7d_micros",
    "credits_included_micros",
    "credits_remaining_micros",
  ];
  if (!quotaFields.some((key) => readMicros(read(key)) !== null)) {
    throw new Error("OpenKodo usage response is missing quota fields.");
  }

  const primary = buildOpenkodoWindow({
    usedMicros: read("cost_5h_micros"),
    capMicros: read("credits_per_5h_micros"),
    resetAt: rollingExpiryIso(read("oldest_5h"), OPENKODO_SESSION_WINDOW_SECONDS, nowMs),
  });
  const secondary = buildOpenkodoWindow({
    usedMicros: read("cost_7d_micros"),
    capMicros: read("credits_per_week_micros"),
    resetAt: rollingExpiryIso(read("oldest_7d"), OPENKODO_WEEKLY_WINDOW_SECONDS, nowMs),
  });
  const included = readMicros(read("credits_included_micros"));
  const remaining = readMicros(read("credits_remaining_micros"));
  // The plan-month window is a true quota period: used is what the period has
  // consumed so far, capped at the included amount (rollover/purchased credits
  // can leave `remaining > included`, which is not negative usage).
  const tertiary = included !== null && included > 0 && remaining !== null
    ? buildOpenkodoWindow({
        usedMicros: Math.min(included, Math.max(0, included - remaining)),
        capMicros: included,
        resetAt: normalizeResetAt(read("period_end")),
      })
    : null;

  const usage = payload.usage && typeof payload.usage === "object"
    ? {
        requests: readMicros(payload.usage.requests),
        input_tokens: readMicros(payload.usage.input_tokens),
        output_tokens: readMicros(payload.usage.output_tokens),
        cached_tokens: readMicros(payload.usage.cached_tokens),
        cost_micros: readMicros(payload.usage.cost_micros),
        cache_hit_pct: typeof payload.usage.cache_hit_pct === "number"
          && Number.isFinite(payload.usage.cache_hit_pct)
          ? payload.usage.cache_hit_pct
          : null,
      }
    : null;

  return { primary_window: primary, secondary_window: secondary, tertiary_window: tertiary, usage };
}

// The CLI's plan strings are already display-ready ("Free", "Pro", "Team").
// Keep them verbatim; fall back to the plan code so an unknown tier still
// reads as something better than the bare brand.
function deriveOpenkodoPlanLabel(plan, planCode) {
  if (isNonEmptyString(plan)) return plan.trim();
  if (!isNonEmptyString(planCode)) return null;
  return planCode
    .trim()
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

// The Bearer apiKey travels on every request, so the origin must be https.
// Plain http is accepted for loopback only (local staging/dev servers).
function resolveOpenkodoOrigin(baseUrl) {
  const origin = String(baseUrl || OPENKODO_API_BASE_URL).replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error("OpenKodo API base URL is invalid.");
  }
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(parsed.hostname);
  if (parsed.protocol !== "https:" && !loopback) {
    throw new Error("OpenKodo API base URL must use https (http is loopback-only).");
  }
  return origin;
}

async function fetchOpenkodoUsage({ origin, apiKey, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(`${origin}${OPENKODO_USAGE_PATH}`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
    });
  } catch (error) {
    throw new Error(`OpenKodo usage request failed: ${error?.message || "network error"}`);
  }
  if (response?.status === 401 || response?.status === 403) {
    const error = new Error(
      "OpenKodo rejected the API key — run `ok auth login` or save a new key in Limits.",
    );
    error.code = "AUTH_EXPIRED";
    throw error;
  }
  if (response?.status === 429) {
    const error = new Error(
      "OpenKodo usage request was rate limited (HTTP 429). Try again shortly.",
    );
    error.code = "RATE_LIMITED";
    throw error;
  }
  if (!response?.ok) {
    throw new Error(`OpenKodo usage request failed (HTTP ${response?.status ?? "?"}).`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error("OpenKodo usage response was not JSON.");
  }
}

// Errors stay readable on their own; the aggregator also reads this property to
// carry the credential source onto the panel row when a fetch fails.
function attachCredentialSource(error, source) {
  if (error && typeof error === "object" && !error.credential_source) {
    error.credential_source = source;
  }
  return error;
}

// Returns `{ configured: false }` without credentials, or the normalized limits
// object on success. Auth expiry throws with `code: "AUTH_EXPIRED"` and every
// other transport/schema failure throws a readable Error — the aggregator in
// usage-limits.js converts both into the panel row.
async function fetchOpenkodoLimits({
  home,
  trackerDir,
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
  baseUrl = null,
  nowMs = Date.now(),
} = {}) {
  const credential = readOpenkodoCredential({ home, trackerDir, env, platform });
  if (!credential.apiKey) return { configured: false };

  const envBaseUrl = env && typeof env === "object" ? env[OPENKODO_BASE_URL_ENV] : null;
  const origin = resolveOpenkodoOrigin(
    baseUrl || (isNonEmptyString(envBaseUrl) ? envBaseUrl : null) || credential.baseUrl,
  );

  let payload;
  try {
    payload = await fetchOpenkodoUsage({
      origin,
      apiKey: credential.apiKey,
      fetchImpl,
    });
  } catch (error) {
    // Keep the credential provenance on transport/auth failures too so the
    // panel can still explain an env-supplied key when the request fails.
    attachCredentialSource(error, credential.source);
    throw error;
  }
  let normalized;
  try {
    normalized = normalizeOpenkodoUsage(payload, { nowMs });
  } catch (error) {
    attachCredentialSource(error, credential.source);
    throw error;
  }
  if (!normalized.primary_window && !normalized.secondary_window && !normalized.tertiary_window) {
    // Every cap was present but unusable (0 / negative). Keep the row without
    // bars rather than inventing one; the panel shows its no-data state.
    return {
      configured: true,
      error: null,
      credential_source: credential.source,
      plan_label: deriveOpenkodoPlanLabel(payload?.plan, payload?.plan_code),
      plan_code: isNonEmptyString(payload?.plan_code) ? payload.plan_code.trim() : null,
      primary_window: null,
      secondary_window: null,
      tertiary_window: null,
      usage: normalized.usage,
      stale: false,
      cached_at: new Date(nowMs).toISOString(),
    };
  }

  return {
    configured: true,
    error: null,
    credential_source: credential.source,
    plan_label: deriveOpenkodoPlanLabel(payload?.plan, payload?.plan_code),
    plan_code: isNonEmptyString(payload?.plan_code) ? payload.plan_code.trim() : null,
    primary_window: normalized.primary_window,
    secondary_window: normalized.secondary_window,
    tertiary_window: normalized.tertiary_window,
    usage: normalized.usage,
    stale: false,
    cached_at: new Date(nowMs).toISOString(),
  };
}

module.exports = {
  OPENKODO_API_BASE_URL,
  OPENKODO_API_KEY_ENV,
  OPENKODO_BASE_URL_ENV,
  OPENKODO_PROVIDER_ID,
  OPENKODO_SESSION_WINDOW_SECONDS,
  OPENKODO_WEEKLY_WINDOW_SECONDS,
  OPENKODO_MICROS_PER_UNIT,
  resolveOpenkodoHome,
  resolveOpenkodoConfigPath,
  resolveOpenkodoConfigCandidates,
  readOpenkodoConfig,
  readOpenkodoCredential,
  readOpenkodoApiKey,
  readOpenkodoBaseUrl,
  normalizeResetAt,
  normalizeOpenkodoUsage,
  deriveOpenkodoPlanLabel,
  resolveOpenkodoOrigin,
  fetchOpenkodoLimits,
};
