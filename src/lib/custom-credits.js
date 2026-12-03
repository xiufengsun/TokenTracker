"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { writeJsonAtomicSync } = require("./atomic-json");
const { normalizeApiKey, resolveProviderKeyDir } = require("./provider-api-key-store");

const PERIODS = [
  { window: "today", slot: "primary_window", cap: "dailyCreditLimit" },
  { window: "week", slot: "secondary_window", cap: "weeklyCreditLimit" },
  { window: "month", slot: "tertiary_window", cap: "monthlyCreditLimit" },
];

class ConfigError extends Error {}

function gatewayUrl(value, { stored, previous } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new ConfigError("Invalid gateway URL."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash) {
    throw new ConfigError("Use an HTTPS gateway URL (or loopback HTTP) without credentials, a query, or a fragment.");
  }
  const base = url.origin + url.pathname.replace(/\/+$/, "");
  // Persisted bases can legitimately end in /v1 behind a versioned proxy.
  // Strip the optional API suffix only from newly entered endpoints.
  if (stored || base === previous?.gatewayBaseUrl) return base;
  return base.replace(/\/v1$/, "").replace(/\/+$/, "");
}

function validateConfig(input, { previous, stored = false } = {}) {
  const gatewayBaseUrl = gatewayUrl(input?.gatewayBaseUrl, { previous, stored });
  const supplied = input.apiKey != null && input.apiKey !== "";
  const retainedKey = previous?.gatewayBaseUrl === gatewayBaseUrl ? previous.apiKey : "";
  const apiKey = normalizeApiKey(supplied ? input.apiKey : retainedKey);
  if (!apiKey) throw new ConfigError("A valid API key is required for this gateway.");

  const displayName = String(input.displayName ?? "").trim();
  if (displayName.length > 80 || /[\u0000-\u001f\u007f]/.test(displayName)) {
    throw new ConfigError("Invalid service name.");
  }
  const config = { gatewayBaseUrl, apiKey, displayName };
  for (const { cap } of PERIODS) {
    const raw = input[cap];
    if (raw == null || raw === "") {
      config[cap] = null;
    } else {
      const value = typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
      if (!Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
        throw new ConfigError("Credit limits must be positive numbers.");
      }
      config[cap] = value;
    }
  }
  if (!PERIODS.some(({ cap }) => config[cap] !== null)) throw new ConfigError("Enter at least one credit limit.");
  return config;
}

function configPath(options) {
  return path.join(resolveProviderKeyDir(options), "custom-credits.json");
}

function readConfig(options) {
  try {
    return validateConfig(JSON.parse(fs.readFileSync(configPath(options), "utf8")), { stored: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function publicConfig(config) {
  return {
    gatewayBaseUrl: config?.gatewayBaseUrl || "",
    displayName: config?.displayName || "",
    dailyCreditLimit: config?.dailyCreditLimit ?? null,
    weeklyCreditLimit: config?.weeklyCreditLimit ?? null,
    monthlyCreditLimit: config?.monthlyCreditLimit ?? null,
    hasApiKey: Boolean(config?.apiKey),
  };
}

function saveConfig(options, input) {
  // Only retain an existing key when editing the same normalized endpoint.
  // A supplied replacement also lets users recover an unreadable old config.
  let previous;
  try {
    previous = readConfig(options);
  } catch (error) {
    if (!input?.apiKey || !(error instanceof ConfigError || error instanceof SyntaxError)) throw error;
  }
  const config = validateConfig(input, { previous });
  writeJsonAtomicSync(configPath(options), config);
  observeCreditConfig(options, config);
  return publicConfig(config);
}

function clearConfig(options) {
  fs.rmSync(configPath(options), { force: true });
  observeCreditConfig(options, null);
  return publicConfig(null);
}

const DAY_MS = 86_400_000;
const OFFSET_MS = 8 * 3_600_000;

// These gateway windows are calendar periods in UTC+8, starting Monday for
// weeks. Use UTC helpers on a shifted timestamp so the host's zone is irrelevant.
function billingPeriod(window, nowMs) {
  const day = new Date(nowMs + OFFSET_MS);
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  const today = Date.UTC(year, month, day.getUTCDate());
  let start = today;
  let end = today + DAY_MS;
  if (window === "week") {
    start = today - ((day.getUTCDay() + 6) % 7) * DAY_MS;
    end = start + 7 * DAY_MS;
  } else if (window === "month") {
    start = Date.UTC(year, month, 1);
    end = Date.UTC(year, month + 1, 1);
  }
  return {
    days: (end - start) / DAY_MS,
    firstDate: new Date(start).toISOString().slice(0, 10),
    today: day.toISOString().slice(0, 10),
    resetAt: new Date(end - OFFSET_MS).toISOString(),
  };
}

function nonnegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function hasUnpricedTraffic(row, day) {
  const active = day?.total_tokens > 0 || day?.req_tokens > 0 || day?.rsp_tokens > 0;
  return active && (day.credit === null || (day.credit === undefined && row.credit === null));
}

// The gateway reports a window total for each model, or null if it lacks a
// price for that model. Preserve zero only when the model consumed no tokens.
function windowCredits(rows) {
  let used = 0;
  for (const row of rows) {
    if (row?.credit === null && row.total_tokens === 0) continue;
    if (!nonnegative(row?.credit)) return null;
    if (Array.isArray(row.daily) && row.daily.some((day) => hasUnpricedTraffic(row, day))) return null;
    used += row.credit;
  }
  return Number.isFinite(used) ? used : null;
}

function tokenCategories(day) {
  if (![day.req_tokens, day.cached_tokens, day.rsp_tokens].every(nonnegative)) return null;
  if (day.cached_tokens > day.req_tokens) return null;
  return [day.req_tokens - day.cached_tokens, day.cached_tokens, day.rsp_tokens];
}

function dailyModelCredits(model, calendar) {
  const byDate = new Map();
  if (!Array.isArray(model?.daily)) return byDate;
  const totals = [0, 0, 0];
  let canEstimate = true;
  for (const day of model.daily) {
    if (!validDate(day?.date) || day.date < calendar.firstDate ||
        day.date > calendar.today || byDate.has(day.date)) return new Map();
    const credits = nonnegative(day.credit) ? day.credit : null;
    const tokens = tokenCategories(day);
    // Explicit null from a gateway with daily billing means unknown price.
    const estimate = !Object.hasOwn(day, "credit");
    byDate.set(day.date, { credits, source: "reported", estimate, tokens });
    if (!tokens) canEstimate = false;
    else tokens.forEach((value, i) => { totals[i] += value; });
  }
  // Older gateways only report the window's input/cache/output credits.
  // Allocate each category against its own token counts. A missing category
  // or day could inflate every estimate, so keep only directly billed days.
  const breakdown = model.credit_breakdown;
  const costs = [breakdown?.input, breakdown?.cached, breakdown?.output];
  const elapsedDays = (Date.parse(calendar.today) - Date.parse(calendar.firstDate)) / DAY_MS + 1;
  if (!canEstimate || byDate.size !== elapsedDays ||
      !costs.every((cost, i) => nonnegative(cost) && (cost === 0 || totals[i] > 0))) return byDate;
  for (const point of byDate.values()) {
    if (!point.estimate) continue;
    point.credits = costs.reduce((sum, cost, i) =>
      sum + (totals[i] ? cost * (point.tokens[i] / totals[i]) : 0), 0);
    point.source = "estimated";
  }
  return byDate;
}

function dailyHistory(rows, calendar) {
  // Only publish dates covered by every model. Missing dates and a model's
  // unpriced traffic must not silently reduce the user's historical total.
  const models = rows.map((row) => dailyModelCredits(row, calendar));
  const history = [];
  for (const date of models[0]?.keys() || []) {
    const points = models.map((model) => model.get(date));
    if (!points.every((point) => nonnegative(point?.credits))) continue;
    const credits = points.reduce((sum, point) => sum + point.credits, 0);
    if (!Number.isFinite(credits)) continue;
    history.push({
      date,
      used_credits: credits,
      source: points.some((point) => point.source === "estimated") ? "estimated" : "reported",
    });
  }
  return history;
}

class GatewayRequestError extends Error {
  constructor(status = null) {
    super(status == null ? "Gateway request failed." : "Gateway returned HTTP " + status + ".");
    this.transient = status === null || status === 408 || status === 429 || status >= 500;
    this.authRejected = status === 401 || status === 403;
  }
}

async function fetchGatewayList(config, requestPath, fetchImpl) {
  let body;
  try {
    const response = await fetchImpl(config.gatewayBaseUrl + requestPath, {
      headers: { Authorization: "Bearer " + config.apiKey, Accept: "application/json" },
      redirect: "error",
    });
    if (!response.ok) throw new GatewayRequestError(response.status);
    body = await response.json();
  } catch (error) {
    // A malformed payload is distinct from a transport failure during fetch or body consumption.
    if (error instanceof GatewayRequestError || error instanceof SyntaxError) throw error;
    throw new GatewayRequestError();
  }
  if (!Array.isArray(body?.data) || body.mock === true) throw new Error("Invalid gateway credit response.");
  return body;
}

async function fetchWindow(config, period, fetchImpl, nowMs) {
  const calendar = billingPeriod(period.window, nowMs);
  const limit = config[period.cap] ?? config.dailyCreditLimit * calendar.days;
  if (!limit) return { usage: null, history: [], partialDates: [] };
  const body = await fetchGatewayList(config, "/v1/usage/by-model?window=" + period.window, fetchImpl);
  if (body.window !== period.window) throw new Error("Wrong gateway credit window.");
  const partialDates = [];
  for (const row of body.data) {
    if (period.window === "today" && row?.credit === null && row.total_tokens > 0) partialDates.push(calendar.today);
    if (!Array.isArray(row?.daily)) continue;
    for (const day of row.daily) {
      if (hasUnpricedTraffic(row, day)) partialDates.push(day.date);
    }
  }
  const used = windowCredits(body.data);
  const history = period.window === "today" && used !== null
    ? [{ date: calendar.today, used_credits: used, source: "reported" }]
    : dailyHistory(body.data, calendar);
  const usage = used === null ? null : creditWindow(used, limit, calendar, config[period.cap] === null);
  return { usage, history, partialDates };
}

function creditWindow(used, limit, calendar, derived) {
  return {
    used_percent: Math.min(100, used / limit * 100),
    used_credits: used,
    limit_credits: limit,
    remaining_credits: Math.max(0, limit - used),
    derived_limit: derived,
    reset_at: calendar.resetAt,
    limit_window_seconds: calendar.days * DAY_MS / 1000,
    unit: "credits",
  };
}

// This endpoint prices each (model, provider) group independently and can
// include days before the start of this month. A null is explicitly unknown.
async function fetchBilledDays(config, fetchImpl, nowMs) {
  const body = await fetchGatewayList(config, "/v1/usage/daily-credit?days=31", fetchImpl);
  const last = new Date(nowMs + OFFSET_MS).toISOString().slice(0, 10);
  const first = new Date(nowMs + OFFSET_MS - 30 * DAY_MS).toISOString().slice(0, 10);
  const days = new Map();
  for (const row of body.data) {
    if (!validDate(row?.date) || row.date < first || row.date > last || days.has(row.date) ||
        (row.credit !== null && !nonnegative(row.credit))) throw new Error("Invalid billed day.");
    days.set(row.date, row.credit);
  }
  return days;
}

// Quota caches live in this process. Give each observed change a new cache
// partition, including when another process rotates a key of the same length.
const configsByDir = new Map();
let configRevision = 0;
const samplesBySnapshot = new WeakMap();
const authorityByReading = new WeakMap();
const authorityByWindow = new WeakMap();
const authorityByHistoryPoint = new WeakMap();
const retainedWindowsByReading = new WeakMap();
const UNAVAILABLE_ERROR = "Gateway credit usage is unavailable. Check the connection, key, and model credit data.";
const CREDIT_CACHE_MAX_AGE_MS = 12 * 3_600_000;

function observeCreditConfig(options, config) {
  const dir = path.resolve(resolveProviderKeyDir(options));
  const previous = configsByDir.get(dir);
  if (previous && isDeepStrictEqual(previous.config, config)) return previous.snapshot;
  if (previous) samplesBySnapshot.get(previous.snapshot).superseded = true;
  if (!config) {
    configsByDir.delete(dir);
    return null;
  }
  const snapshot = Object.freeze({ ...config, revision: ++configRevision });
  configsByDir.set(dir, { config, snapshot });
  samplesBySnapshot.set(snapshot, createSampleState());
  return snapshot;
}

function createSampleState() {
  return { windows: new Map(), history: new Map(), pending: null, authority: {}, superseded: false };
}

function readCreditLimitsConfig(options) {
  if (!resolveProviderKeyDir(options)) return null;
  let config;
  try { config = readConfig(options); } catch {
    config = { error: "Invalid custom credit configuration." };
  }
  return observeCreditConfig(options, config);
}

async function fetchCustomCreditLimits({
  home, trackerDir, fetchImpl = fetch, nowMs, config = readCreditLimitsConfig({ home, trackerDir }),
} = {}) {
  if (!config) return { configured: false };
  if (config.error) return { configured: true, error: config.error };
  // Different aggregate selections may poll the same account concurrently. A
  // single flight per immutable configuration keeps cache updates in sample order.
  let state = samplesBySnapshot.get(config);
  if (!state) {
    state = createSampleState();
    samplesBySnapshot.set(config, state);
  }
  if (state.superseded) return { configured: false, daily_history: [] };
  if (!state.pending) {
    state.pending = sampleCreditLimits(config, fetchImpl, nowMs, state)
      .finally(() => { state.pending = null; });
  }
  return state.pending;
}

async function sampleCreditLimits(config, fetchImpl, nowMs, state) {
  // The gateway chooses periods when it receives the request. A batch that
  // straddled midnight must not publish or populate the last-good readings.
  for (let attempt = 0; attempt < 2; attempt++) {
    const startedAt = nowMs ?? Date.now();
    const responses = await Promise.allSettled([
      ...PERIODS.map((period) => fetchWindow(config, period, fetchImpl, startedAt)),
      fetchBilledDays(config, fetchImpl, startedAt),
    ]);
    if (state.superseded) return { configured: false, daily_history: [] };
    // Losing authorization invalidates even otherwise-unexpired cached values.
    const authRejected = responses.some((r) => r.reason?.authRejected);
    if (authRejected) {
      state.windows.clear();
      state.history.clear();
      state.authority.unavailable = {
        configured: true, plan_label: config.displayName || null, error: UNAVAILABLE_ERROR, daily_history: [],
      };
      state.authority = {};
    }
    const endedAt = nowMs ?? Date.now();
    if (Math.floor((startedAt + OFFSET_MS) / DAY_MS) !== Math.floor((endedAt + OFFSET_MS) / DAY_MS)) continue;
    const billedDays = responses.pop().value;
    const limits = assembleCreditPeriods(config, endedAt, responses, billedDays, state, !authRejected);
    authorityByReading.set(limits, { state, authorization: state.authority });
    return limits;
  }
  return { configured: true, plan_label: config.displayName || null, error: "Gateway billing period changed during the request." };
}

function assembleCreditPeriods(config, nowMs, results, billedDays, state, canRetain) {
  const limits = { configured: true, plan_label: config.displayName || null, error: null };
  const history = new Map();
  const partialDates = new Set();
  // Shorter windows win within a source; reported billing always beats an estimate.
  for (const [index, result] of results.entries()) {
    limits[PERIODS[index].slot] = result.status === "fulfilled" ? result.value.usage : null;
    if (result.status !== "fulfilled") continue;
    for (const date of result.value.partialDates) partialDates.add(date);
    for (const point of result.value.history) {
      const previous = history.get(point.date);
      if (!previous || (previous.source === "estimated" && point.source === "reported")) {
        history.set(point.date, point);
      }
    }
  }
  // A failed today endpoint need not hide the daily bar when every model
  // in a longer window reported a price for today. Never build a quota
  // from a token-weighted estimate or a partial billed-days aggregate.
  const day = billingPeriod("today", nowMs);
  const measured = history.get(day.today);
  if (!limits.primary_window && config.dailyCreditLimit && measured?.source === "reported" &&
      !partialDates.has(day.today) && (billedDays?.get(day.today) !== null || measured.used_credits === 0)) {
    limits.primary_window = creditWindow(measured.used_credits, config.dailyCreditLimit, day, false);
  }
  for (const [date, credits] of billedDays || []) {
    if (credits === null) {
      partialDates.add(date);
      history.delete(date);
      continue;
    }
    history.set(date, {
      date, used_credits: credits, source: "reported",
      ...(partialDates.has(date) ? { partial: true } : {}),
    });
  }
  retainCreditWindows(limits, results, state.windows, partialDates, nowMs, canRetain);
  limits.daily_history_end = day.today;
  limits.partial = PERIODS.some(({ cap, slot }) => (config[cap] ?? config.dailyCreditLimit) && !limits[slot]);
  limits.daily_history = [...history.values()].sort((a, b) => a.date.localeCompare(b.date));
  trackCreditHistory(state.history, limits.daily_history, partialDates, nowMs);
  if (!PERIODS.some(({ slot }) => limits[slot])) {
    limits.error = UNAVAILABLE_ERROR;
  }
  return limits;
}

function retainCreditWindows(limits, results, windows, unpricedDates, nowMs, canRetain) {
  const retained = new Map();
  const modelDaysUnavailable = results.slice(1).every((result) => result.reason?.transient);
  for (const [index, { slot, window }] of PERIODS.entries()) {
    const { value, reason } = results[index];
    const period = billingPeriod(window, nowMs);
    const previous = windows.get(slot);
    // An unpriced day disqualifies even a successful by-model total from
    // becoming the fallback for a later poll.
    const unpriced = [...unpricedDates].some((date) => date >= period.firstDate && date <= period.today);
    if (previous && (unpriced || !previous.usage)) {
      previous.authority.invalidated = true;
      windows.delete(slot);
    }
    if (limits[slot]) {
      // Fresh and retained readings from the same billing period can both
      // outlive this poll in another aggregate selection.
      const usage = limits[slot];
      const authority = !unpriced && previous?.usage?.reset_at === usage.reset_at ? previous.authority : {};
      authorityByWindow.set(usage, authority);
      // A by-model total with an unpriced day is displayable for this poll.
      // Keep its revocation handle until the next poll, without a fallback.
      windows.set(slot, unpriced ? { authority } : {
        capturedAt: nowMs, usage, fromModelDays: !value?.usage, authority, canRetain,
      });
      continue;
    }
    if (unpriced || !previous?.usage) continue;
    // A daily total reconstructed from model-days needs complete coverage
    // whenever those endpoints respond.
    const age = nowMs - previous.capturedAt;
    if (!reason?.transient || (previous.fromModelDays && !modelDaysUnavailable) ||
        age < 0 || age >= CREDIT_CACHE_MAX_AGE_MS || Date.parse(previous.usage.reset_at) <= nowMs) {
      previous.authority.invalidated = true;
      windows.delete(slot);
      continue;
    }
    if (!previous.canRetain || !canRetain) continue;
    limits[slot] = previous.usage;
    retained.set(slot, previous);
  }
  if (retained.size) {
    retainedWindowsByReading.set(limits, retained);
    const oldestCachedAt = Math.min(...Array.from(retained.values(), (reading) => reading.capturedAt));
    limits.stale = true;
    limits.source = "memory-cache";
    limits.cached_at = new Date(oldestCachedAt).toISOString();
  }
}

function trackCreditHistory(authorities, history, unpricedDates, nowMs) {
  const first = new Date(nowMs + OFFSET_MS - 30 * DAY_MS).toISOString().slice(0, 10);
  for (const date of authorities.keys()) {
    if (date < first) authorities.delete(date);
  }
  for (const date of unpricedDates) {
    const authority = authorities.get(date);
    if (authority) authority.invalidated = true;
    authorities.delete(date);
  }
  for (const point of history) {
    const authority = authorities.get(point.date) ?? {};
    authorities.set(point.date, authority);
    authorityByHistoryPoint.set(point, authority);
  }
}

function creditReadingWithProvenance(limits, provenance) {
  const reading = { ...limits, provenance };
  const authority = authorityByReading.get(limits);
  if (authority) authorityByReading.set(reading, authority);
  const retained = retainedWindowsByReading.get(limits);
  if (retained) retainedWindowsByReading.set(reading, retained);
  return reading;
}

// A slow sibling provider can hold an aggregate across a reset, an outage
// deadline or an authoritative correction observed by a different selection.
function currentCreditReading(limits, nowMs) {
  const authority = authorityByReading.get(limits);
  if (authority?.state.superseded) return { configured: false, daily_history: [] };
  const unavailable = authority?.authorization.unavailable;
  if (unavailable) return unavailable;
  if (!limits?.configured) return limits;
  const retained = retainedWindowsByReading.get(limits);
  let current;
  let oldestCachedAt = Infinity;
  for (const { slot } of PERIODS) {
    const window = limits[slot];
    if (!window) continue;
    const previous = retained?.get(slot);
    if (Date.parse(window.reset_at) <= nowMs || authorityByWindow.get(window)?.invalidated ||
        (previous && (nowMs < previous.capturedAt || nowMs - previous.capturedAt >= CREDIT_CACHE_MAX_AGE_MS))) {
      current ??= { ...limits, partial: true };
      current[slot] = null;
    } else if (previous) {
      oldestCachedAt = Math.min(oldestCachedAt, previous.capturedAt);
    }
  }
  const history = limits.daily_history;
  if (history?.some((point) => authorityByHistoryPoint.get(point)?.invalidated)) {
    current ??= { ...limits };
    current.daily_history = history.filter((point) => !authorityByHistoryPoint.get(point)?.invalidated);
  }
  if (!current) return limits;
  if (Number.isFinite(oldestCachedAt)) {
    current.cached_at = new Date(oldestCachedAt).toISOString();
  } else {
    delete current.cached_at;
    delete current.source;
    delete current.stale;
  }
  if (!PERIODS.some(({ slot }) => current[slot])) current.error = UNAVAILABLE_ERROR;
  return current;
}

// The aggregate cache normally allows a five-second minimum lifetime. A
// private calendar budget must expire exactly at its reset or fallback deadline.
function creditCacheExpiresAtMs(limits) {
  let expiry = Infinity;
  if (limits?.stale) expiry = Date.parse(limits.cached_at) + CREDIT_CACHE_MAX_AGE_MS;
  for (const { slot } of PERIODS) {
    if (limits?.[slot]) expiry = Math.min(expiry, Date.parse(limits[slot].reset_at));
  }
  return expiry;
}

module.exports = { creditCacheExpiresAtMs, creditReadingWithProvenance, currentCreditReading, ConfigError, readConfig, publicConfig, saveConfig, clearConfig, readCreditLimitsConfig, fetchCustomCreditLimits };
