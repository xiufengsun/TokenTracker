"use strict";

// Manual quota readings for pools whose usage lives only in a web dashboard
// (Muse / ChatGPT / Dots). The MCP server exposes these values read-only; the
// CLI is the single writer so an agent can never edit its own quota inputs.

const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomicSync } = require("./atomic-json");

const MANUAL_POOL_PROVIDERS = Object.freeze(["muse", "chatgpt", "dots"]);
const MANUAL_LIMITS_FILE = "manual-limits.json";
const MANUAL_LOCK_TIMEOUT_MS = 10_000;
const MANUAL_LOCK_RETRY_MS = 10;
const MANUAL_LOCK_STALE_MS = 30_000;
const MANUAL_RECLAIM_ORPHAN_MS = 1_000;
const MANUAL_RECLAIM_OWNER_FILE = "owner.json";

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

function readManualLimits({ trackerDir, strict = false } = {}) {
  const filePath = resolveManualLimitsPath({ trackerDir });
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("manual limits file must contain a JSON object");
    }
    if (parsed.providers !== undefined
      && (typeof parsed.providers !== "object" || Array.isArray(parsed.providers) || parsed.providers === null)) {
      throw new Error("providers must be a JSON object");
    }
    const providers = parsed.providers !== undefined ? parsed.providers : {};
    return { providers: { ...providers } };
  } catch (error) {
    if (error?.code === "ENOENT") return { providers: {} };
    if (strict) {
      throw new Error(`Cannot read ${filePath}: ${error?.message || error}`);
    }
    console.error(`[manual-limits] Ignoring unreadable ${filePath}: ${error?.message || error}`);
    return { providers: {} };
  }
}

function readManualPool({ trackerDir, provider, strict = false }) {
  const key = normalizeManualProvider(provider);
  const { providers } = readManualLimits({ trackerDir, strict });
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
  const text = String(value).trim();
  const match = text.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i,
  );
  if (!match) throw new Error(`${name} must be an ISO-8601 date/time.`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    throw new Error(`${name} must be an ISO-8601 date/time.`);
  }
  const probe = new Date(0);
  probe.setUTCFullYear(year, month, 0);
  const daysInMonth = probe.getUTCDate();
  if (day < 1 || day > daysInMonth) {
    throw new Error(`${name} must be an ISO-8601 date/time.`);
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`${name} must be an ISO-8601 date/time.`);
    }
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`${name} must be an ISO-8601 date/time.`);
  return new Date(ms).toISOString();
}

function sleepSync(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function releaseManualLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* the lock is already gone */
  }
}

function readManualReclaimOwner(reclaimPath) {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(reclaimPath, MANUAL_RECLAIM_OWNER_FILE), "utf8"),
    );
    const pid = Number(parsed?.pid);
    const createdAt = Number(parsed?.createdAt);
    return {
      pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
      createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0,
    };
  } catch {
    return null;
  }
}

function tryRecoverAbandonedReclaim(reclaimPath, nowMs) {
  let owner = null;
  let mtimeMs;
  try {
    owner = readManualReclaimOwner(reclaimPath);
    mtimeMs = fs.statSync(reclaimPath).mtimeMs;
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const ownerPid = owner?.pid || 0;
  const ageMs = nowMs - (owner?.createdAt || mtimeMs);
  const stale = ownerPid > 0
    ? (!isProcessAlive(ownerPid) && ageMs > 1_000)
    : ageMs > MANUAL_RECLAIM_ORPHAN_MS;
  if (!stale) return;

  // Move the abandoned guard aside atomically, then remove the private copy so
  // a new reclaimer can acquire the canonical path in the next retry.
  const tombstone = `${reclaimPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.renameSync(reclaimPath, tombstone);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  try {
    const movedOwner = readManualReclaimOwner(tombstone);
    if (movedOwner && movedOwner.pid > 0
      && movedOwner.pid !== ownerPid && isProcessAlive(movedOwner.pid)) {
      // The rename raced with a live contender; put its guard back if the
      // canonical path is still free.
      try {
        fs.renameSync(tombstone, reclaimPath);
        return;
      } catch {
        /* a newer guard already owns the canonical path */
      }
    }
    fs.rmSync(tombstone, { recursive: true, force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function tryRemoveStaleManualLock(lockPath, nowMs) {
  // One reclaimer at a time: without this mutex two processes could both
  // decide the same stale lock is theirs to remove, and one could delete a
  // live replacement acquired by the other.
  const reclaimPath = `${lockPath}.reclaim`;
  try {
    fs.mkdirSync(reclaimPath);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    tryRecoverAbandonedReclaim(reclaimPath, nowMs);
    return;
  }
  try {
    fs.writeFileSync(
      path.join(reclaimPath, MANUAL_RECLAIM_OWNER_FILE),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
      "utf8",
    );
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "r");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      const ageMs = nowMs - stat.mtimeMs;
      let owner = null;
      try {
        owner = JSON.parse(fs.readFileSync(fd, "utf8"));
      } catch {
        owner = null;
      }
      const ownerPid = owner && Number.isInteger(Number(owner.pid)) ? Number(owner.pid) : 0;
      const stale = ownerPid > 0
        ? (!isProcessAlive(ownerPid) && ageMs > 1000)
        : ageMs > MANUAL_LOCK_STALE_MS;
      if (!stale) return;
    } finally {
      fs.closeSync(fd);
    }
    fs.unlinkSync(lockPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  } finally {
    try {
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    } catch {
      /* another cleanup already removed it */
    }
  }
}

/**
 * Serialize the read-modify-write transaction across processes. The lock is
 * synchronous so existing CLI callers keep their synchronous contract.
 */
function withManualLimitsLock(trackerDir, task, {
  timeoutMs = MANUAL_LOCK_TIMEOUT_MS,
  retryMs = MANUAL_LOCK_RETRY_MS,
} = {}) {
  const filePath = resolveManualLimitsPath({ trackerDir });
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      tryRemoveStaleManualLock(lockPath, Date.now());
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for manual limits lock: ${lockPath}`);
      }
      sleepSync(retryMs);
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + "\n", "utf8");
      fs.closeSync(fd);
      fd = null;
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      releaseManualLock(lockPath);
      throw error;
    }
    try {
      return task();
    } finally {
      releaseManualLock(lockPath);
    }
  }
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
  return withManualLimitsLock(trackerDir, () => {
    const { providers } = readManualLimits({ trackerDir, strict: true });
    const existing = providers[key] && typeof providers[key] === "object" ? { ...providers[key] } : {};
    const nowValue = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(nowValue.getTime())) throw new Error("now must be a valid date.");

    let remainingValue = parseOptionalNumber(remaining, "remaining");
    let limitValue = parseOptionalNumber(limit, "limit");
    let usedValue = parseOptionalNumber(used, "used");
    if (remainingValue !== null && remainingValue < 0) throw new Error("remaining must be >= 0.");
    if (limitValue !== null && limitValue <= 0) throw new Error("limit must be > 0.");
    if (usedValue !== null && usedValue < 0) throw new Error("used must be >= 0.");

    const existingLimit = Number.isFinite(existing.limit) ? existing.limit : null;
    const effectiveLimit = limitValue !== null ? limitValue : existingLimit;
    if (effectiveLimit !== null && remainingValue !== null && remainingValue > effectiveLimit) {
      throw new Error("remaining cannot exceed limit.");
    }
    if (effectiveLimit !== null && usedValue !== null && usedValue > effectiveLimit) {
      throw new Error("used cannot exceed limit.");
    }
    if (effectiveLimit !== null && remainingValue !== null && usedValue !== null) {
      const tolerance = Number.EPSILON * Math.max(1, Math.abs(effectiveLimit)) * 8;
      if (Math.abs(usedValue + remainingValue - effectiveLimit) > tolerance) {
        throw new Error("used and remaining must add up to limit.");
      }
    }
    if (remainingValue === null) {
      if (usedValue !== null && effectiveLimit !== null) {
        remainingValue = effectiveLimit - usedValue;
        if (remainingValue < 0) throw new Error("used cannot exceed limit.");
      } else {
        throw new Error("Provide --remaining (or both --used and --limit).");
      }
    }
    if (usedValue === null) {
      usedValue = effectiveLimit !== null
        ? Math.max(0, effectiveLimit - remainingValue)
        : (Number.isFinite(existing.used) ? existing.used : null);
    }

    const next = { ...existing };
    next.plan_label = typeof plan_label === "string" && plan_label.trim() ? plan_label.trim() : (plan_label === "" ? null : next.plan_label ?? null);
    if (typeof unit === "string" && unit.trim()) next.unit = unit.trim();
    else if (unit === "") next.unit = null;
    else if (!("unit" in next)) next.unit = null;
    if (typeof note === "string") next.note = note.trim() ? note.trim() : null;
    else if (!("note" in next)) next.note = null;
    next.remaining = remainingValue;
    next.limit = effectiveLimit;
    next.used = usedValue;
    const nextResetAt = parseOptionalDate(reset_at, "reset_at");
    if (reset_at !== undefined) next.reset_at = nextResetAt;
    else if (!("reset_at" in next)) next.reset_at = null;
    const nextCapturedAt = parseOptionalDate(captured_at, "captured_at") || nowValue.toISOString();
    next.captured_at = nextCapturedAt;

    providers[key] = next;
    writeJsonAtomicSync(resolveManualLimitsPath({ trackerDir }), { providers });
    return { provider: key, ...next };
  });
}

function removeManualLimit({ trackerDir, provider } = {}) {
  const key = normalizeManualProvider(provider);
  return withManualLimitsLock(trackerDir, () => {
    const { providers } = readManualLimits({ trackerDir, strict: true });
    if (!(key in providers)) return { provider: key, removed: false };
    delete providers[key];
    writeJsonAtomicSync(resolveManualLimitsPath({ trackerDir }), { providers });
    return { provider: key, removed: true };
  });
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
