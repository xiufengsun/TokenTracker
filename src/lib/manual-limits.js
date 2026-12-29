"use strict";

// Manual quota readings for pools whose usage lives only in a web dashboard
// (Muse / ChatGPT / Dots). The MCP server exposes these values read-only; the
// CLI is the single writer so an agent can never edit its own quota inputs.

const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomicSync } = require("./atomic-json");

const MANUAL_POOL_PROVIDERS = Object.freeze(["muse", "chatgpt", "dots"]);
const MANUAL_LIMITS_FILE = "manual-limits.json";

function normalizeManualProvider(provider) {
  const key = String(provider || "").trim().toLowerCase();
  if (!MANUAL_POOL_PROVIDERS.includes(key)) {
    throw new Error(
      `Unknown manual pool "${provider}". Supported pools: ${MANUAL_POOL_PROVIDERS.join(", ")}.`,
    );
  }
  return key;
}

function resolveManualLimitsPath({ trackerDir }) {
  if (typeof trackerDir !== "string" || !trackerDir.trim()) {
    throw new Error("trackerDir is required to resolve manual-limits.json");
  }
  return path.join(trackerDir.trim(), MANUAL_LIMITS_FILE);
}

function readManualLimits({ trackerDir } = {}) {
  const filePath = resolveManualLimitsPath({ trackerDir });
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const providers = parsed && typeof parsed.providers === "object" && !Array.isArray(parsed.providers)
      ? parsed.providers
      : {};
    return { providers: { ...providers } };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.error(`[manual-limits] Ignoring unreadable ${filePath}: ${error?.message || error}`);
    }
    return { providers: {} };
  }
}

function readManualPool({ trackerDir, provider }) {
  const key = normalizeManualProvider(provider);
  const { providers } = readManualLimits({ trackerDir });
  const entry = providers[key];
  return entry && typeof entry === "object" ? { ...entry } : null;
}

function parseOptionalNumber(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a finite number.`);
  return number;
}

function parseOptionalDate(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const ms = Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new Error(`${name} must be an ISO-8601 date/time.`);
  return new Date(ms).toISOString();
}

/**
 * Write one manual pool reading. Fields left out keep their previous values;
 * captured_at refreshes unless the caller supplies one explicitly.
 */
function setManualLimit({
  trackerDir,
  provider,
  remaining,
  limit,
  used,
  unit,
  plan_label,
  reset_at,
  captured_at,
  note,
  now = new Date(),
} = {}) {
  const key = normalizeManualProvider(provider);
  const existing = readManualPool({ trackerDir, provider: key }) || {};
  let remainingValue = parseOptionalNumber(remaining, "remaining");
  let limitValue = parseOptionalNumber(limit, "limit");
  let usedValue = parseOptionalNumber(used, "used");
  if (remainingValue !== null && remainingValue < 0) throw new Error("remaining must be >= 0.");
  if (limitValue !== null && limitValue <= 0) throw new Error("limit must be > 0.");
  if (usedValue !== null && usedValue < 0) throw new Error("used must be >= 0.");

  if (remainingValue === null && limitValue !== null && usedValue !== null) {
    remainingValue = limitValue - usedValue;
    if (remainingValue < 0) throw new Error("used cannot exceed limit.");
  }
  if (usedValue === null && limitValue !== null && remainingValue !== null) {
    if (remainingValue > limitValue) throw new Error("remaining cannot exceed limit.");
    usedValue = limitValue - remainingValue;
  }
  if (remainingValue === null) {
    throw new Error("Provide --remaining (or both --used and --limit).");
  }

  const next = { ...existing };
  next.plan_label = typeof plan_label === "string" && plan_label.trim() ? plan_label.trim() : (plan_label === "" ? null : next.plan_label ?? null);
  if (typeof unit === "string" && unit.trim()) next.unit = unit.trim();
  else if (unit === "") next.unit = null;
  else if (!("unit" in next)) next.unit = null;
  if (typeof note === "string") next.note = note.trim() ? note.trim() : null;
  else if (!("note" in next)) next.note = null;
  next.remaining = remainingValue;
  next.limit = limitValue !== null ? limitValue : (Number.isFinite(existing.limit) ? existing.limit : null);
  next.used = usedValue !== null ? usedValue : (Number.isFinite(existing.used) ? existing.used : null);
  const nextResetAt = parseOptionalDate(reset_at, "reset_at");
  if (reset_at !== undefined) next.reset_at = nextResetAt;
  else if (!("reset_at" in next)) next.reset_at = null;
  const nextCapturedAt = parseOptionalDate(captured_at, "captured_at")
    || (now instanceof Date ? now.toISOString() : new Date(now).toISOString());
  next.captured_at = nextCapturedAt;

  const { providers } = readManualLimits({ trackerDir });
  providers[key] = next;
  writeJsonAtomicSync(resolveManualLimitsPath({ trackerDir }), { providers });
  return { provider: key, ...next };
}

function removeManualLimit({ trackerDir, provider } = {}) {
  const key = normalizeManualProvider(provider);
  const { providers } = readManualLimits({ trackerDir });
  if (!(key in providers)) return { provider: key, removed: false };
  delete providers[key];
  writeJsonAtomicSync(resolveManualLimitsPath({ trackerDir }), { providers });
  return { provider: key, removed: true };
}

module.exports = {
  MANUAL_POOL_PROVIDERS,
  MANUAL_LIMITS_FILE,
  normalizeManualProvider,
  resolveManualLimitsPath,
  readManualLimits,
  readManualPool,
  setManualLimit,
  removeManualLimit,
};
