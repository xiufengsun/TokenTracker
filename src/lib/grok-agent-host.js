"use strict";

// Grok Build 2.x stores sessions under a background service:
//   <grok home>/agent-host/sessions/<session-id>/usage.json  token counts
//   <grok home>/agent-host/sessions/<session-id>/meta.json   cwd, title, creation time
// The conversation itself is in session.sqlite, which is never opened here.
//
// usage.json is not a log. Grok rewrites the whole file, a turn can be written
// with zero tokens and filled in later, and late usage arrives as a second row
// whose turnId is "usage:<original turnId>". Byte offsets mean nothing for such
// a file, so the cursor remembers what was already counted per (turn, model)
// and replaces just the contributions of changed turns. The total can stay
// constant while the model, cache breakdown, timestamp or cost changes.

const fs = require("node:fs");
const path = require("node:path");
const { eventCostCoverage, mergeCostCoverage, normalizeCostCoverage } = require("./cost-provenance");

const GROK_AGENT_HOST_FORMAT = "agent-host";
const USAGE_FILENAME = "usage.json";
const META_FILENAME = "meta.json";
const TALLY_FILENAME = "grok-session-tally";
const LATE_USAGE_PREFIX = "usage:";
// The 1.x log and the 2.x file stamp the end of one turn separately.
const LEGACY_CUTOFF_TOLERANCE_MS = 10_000;
const COLUMNS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function resolveGrokAgentHostRoot(home) {
  return path.join(home, "agent-host", "sessions");
}

function isGrokAgentHostUsagePath(filePath) {
  return typeof filePath === "string" && path.basename(filePath) === USAGE_FILENAME;
}

function isGrokAgentHostOffset(entry) {
  return entry?.format === GROK_AGENT_HOST_FORMAT;
}

// A missing meta.json is tolerated. One that exists but cannot be read is
// reported: without its creation time a fork's inherited turns look new.
function readGrokAgentHostMeta(sessionDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(sessionDir, META_FILENAME), "utf8");
  } catch (error) {
    return { cwd: null, title: null, createdAtMs: null, unreadable: error?.code !== "ENOENT" };
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    meta = null;
  }
  if (!meta || typeof meta !== "object") {
    return { cwd: null, title: null, createdAtMs: null, unreadable: true };
  }
  const createdAtMs = Number(meta.createdAtMs);
  return {
    cwd: text(Array.isArray(meta.workspacePaths) ? meta.workspacePaths[0] : null),
    title: text(meta.title),
    createdAtMs: Number.isFinite(createdAtMs) && createdAtMs > 0 ? createdAtMs : null,
    unreadable: false,
  };
}

function listGrokAgentHostUsageFiles(home) {
  const root = resolveGrokAgentHostRoot(home);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => path.join(root, entry.name, USAGE_FILENAME))
    .filter((usagePath) => fs.existsSync(usagePath))
    .sort((a, b) => a.localeCompare(b));
}

function resolveGrokAgentHostSessions(home) {
  return listGrokAgentHostUsageFiles(home)
    .map((usagePath) => {
      const sessionDir = path.dirname(usagePath);
      const nativeSessionId = path.basename(sessionDir);
      const meta = readGrokAgentHostMeta(sessionDir);
      return {
        usageFormat: GROK_AGENT_HOST_FORMAT,
        sessionDir,
        updatesPath: usagePath,
        // A 1.x session opened in 2.x can keep its id. The two files are
        // counted separately, so they need separate snapshots.
        sessionId: `${GROK_AGENT_HOST_FORMAT}:${nativeSessionId}`,
        nativeSessionId,
        cwd: meta.cwd,
        title: meta.title,
        createdAtMs: meta.createdAtMs,
        metaUnreadable: meta.unreadable,
        signals: {},
        summary: {},
      };
    })
    // Oldest first, so a turn copied into a fork is claimed by its original.
    // Sessions without meta.json sort last so a missing createdAtMs cannot
    // hijack turns from an older session with a known creation time.
    .sort((a, b) =>
      (a.createdAtMs ?? Number.POSITIVE_INFINITY) - (b.createdAtMs ?? Number.POSITIVE_INFINITY) ||
      a.updatesPath.localeCompare(b.updatesPath),
    );
}

function baseTurnId(turnId) {
  return turnId.startsWith(LATE_USAGE_PREFIX) ? turnId.slice(LATE_USAGE_PREFIX.length) : turnId;
}

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Child rollups arrive as usage:<childSessionId>:…. Late usage of the same
// turn is usage:<turnId> with no further suffix.
function childRollupSessionId(turnId) {
  if (typeof turnId !== "string" || !turnId.startsWith(LATE_USAGE_PREFIX)) return null;
  const rest = turnId.slice(LATE_USAGE_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0) return null;
  const childId = rest.slice(0, split);
  return SESSION_UUID.test(childId) ? childId : null;
}

function childHasRetainedUsage(childUsagePath, knownOffsets) {
  const entry = knownOffsets?.[childUsagePath];
  if (!isGrokAgentHostOffset(entry) || !entry.rows || typeof entry.rows !== "object") return false;
  return Object.keys(entry.rows).length > 0;
}

function isAdmissibleTurn(turn, events) {
  if (!Array.isArray(events) || events.length === 0) return false;
  const total = events.reduce((sum, event) => sum + event.total_tokens, 0);
  return !(turn.usage.totalTokens > 0 && total < turn.usage.totalTokens);
}

function childSessionHasUsage(session, childId, extractEvents, knownOffsets, canChildTakeOver = null) {
  if (!childId) return false;
  const sessionsRoot = path.dirname(path.dirname(session.updatesPath || ""));
  const childDir = path.join(sessionsRoot, childId);
  const childUsagePath = path.join(childDir, USAGE_FILENAME);
  // Once a child session has already taken over and retained counted rows in
  // the incremental cursor, keep the parent rollup suppressed even if the
  // child file is transiently rewritten to a zero-token placeholder or is
  // mid-write (the child retains its prior rows and would otherwise double-count).
  if (childHasRetainedUsage(childUsagePath, knownOffsets)) return true;
  // Ledger-specific eligibility (e.g. project queue requires child project attribution).
  if (typeof canChildTakeOver === "function" && !canChildTakeOver(childId)) return false;
  const childMeta = readGrokAgentHostMeta(childDir);
  if (childMeta.unreadable) return false;
  const childTurns = readGrokAgentHostTurns(childUsagePath);
  if (!Array.isArray(childTurns)) return false;
  return childTurns.some((turn) => {
    if (isInheritedTurn(turn, childMeta.createdAtMs)) return false;
    if (typeof extractEvents === "function") {
      return isAdmissibleTurn(turn, extractTurnEvents(turn, extractEvents));
    }
    if ((Number(turn?.usage?.totalTokens) || 0) > 0) return true;
    const models = turn?.usage?.modelUsage;
    if (!models || typeof models !== "object") return false;
    return Object.values(models).some((entry) => {
      if (!entry || typeof entry !== "object") return false;
      return (Number(entry.totalTokens) || 0) > 0 ||
        (Number(entry.inputTokens) || 0) > 0 ||
        (Number(entry.outputTokens) || 0) > 0 ||
        (Number(entry.cachedReadTokens) || 0) > 0 ||
        (Number(entry.cacheCreationTokens) || 0) > 0 ||
        (Number(entry.reasoningTokens) || 0) > 0;
    });
  });
}

function rowKeyParts(key) {
  const separator = key.indexOf("|");
  const rawId = key.slice(0, separator);
  return { rawId, turnId: baseTurnId(rawId), model: key.slice(separator + 1) };
}

// Returns null when the file cannot be read or is half-written.
function readGrokAgentHostTurns(usagePath) {
  let usage;
  try {
    usage = JSON.parse(fs.readFileSync(usagePath, "utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(usage?.turns)) return null;
  const sessionModel = text(usage.session?.primaryModelId);
  const turns = [];
  for (const turn of usage.turns) {
    if (!turn || typeof turn !== "object") continue;
    const endedAtMs = Date.parse(turn.endedAt);
    const hasEnd = Number.isFinite(endedAtMs);
    const timestampMs = hasEnd ? endedAtMs : Date.parse(usage.updatedAt);
    // turnNumber alone is not unique: a late usage row repeats its turn's number.
    // A synthetic id must not collide with another session's first turn.
    const turnId = text(turn.turnId) ||
      `${path.basename(path.dirname(usagePath))}:turn-${turn.turnNumber}-${turn.endedAt || ""}`;
    if (!Number.isFinite(timestampMs)) continue;
    turns.push({
      turnId,
      baseTurnId: baseTurnId(turnId),
      endedAtMs: hasEnd ? endedAtMs : null,
      timestamp: new Date(timestampMs).toISOString(),
      model: text(turn.primaryModelId) || sessionModel || "grok-build",
      usage: turn,
    });
  }
  return turns;
}

// "Session totals cover the whole conversation, including history inherited by
// resume or fork" (Grok user guide). A turn that ended before the session
// existed was paid for in the session it was copied from.
function isInheritedTurn(turn, createdAtMs) {
  return createdAtMs != null && turn.endedAtMs != null && turn.endedAtMs < createdAtMs;
}

// Reuses the 1.x turn_completed reader so both formats share one definition of
// token columns, model splitting and reported cost.
function extractTurnEvents(turn, extractEvents) {
  const events = extractEvents(
    {
      params: {
        update: { sessionUpdate: "turn_completed", usage: turn.usage },
        _meta: { eventId: turn.turnId, agentTimestampMs: turn.timestamp },
      },
    },
    turn.timestamp,
    turn.model,
    0,
  );
  // Two raw model names can share one canonical name.
  const byModel = new Map();
  for (const event of events) {
    const raw = turn.usage.modelUsage?.[event.eventId.slice(turn.turnId.length + 1)];
    const parent = events.length === 1 ? turn.usage : null;
    for (const [field, key] of [["model_calls", "modelCalls"], ["api_duration_ms", "apiDurationMs"]]) {
      const value = raw?.[key] ?? raw?.[field] ?? parent?.[key] ?? parent?.[field];
      event[field] = value != null && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
    }
    event.baseTurnId = turn.baseTurnId;
    const current = byModel.get(event.model);
    if (!current) {
      byModel.set(event.model, event);
      continue;
    }
    mergeCostCoverage(current, event, 1);
    for (const column of COLUMNS) current[column] += event[column];
    current.billable_total_tokens = current.total_tokens;
    for (const field of ["model_calls", "api_duration_ms"]) {
      current[field] = current[field] == null || event[field] == null ? null : current[field] + event[field];
    }
    current.total_cost_usd = current.cost_coverage?.reported_usd ?? 0;
  }
  return [...byModel.values()];
}

function isCostReported(event) {
  return event.cost_coverage?.reported_events > 0;
}

// Keep the compact cursor limited to usage metadata. Recreating coverage from
// the origin lets a late price replace the old unreported subset exactly;
// mixed-alias or multi-event rows preserve their normalized coverage verbatim.
function packEvent(event) {
  const coverage = normalizeCostCoverage(event.cost_coverage);
  const usd = isCostReported(event) ? (coverage?.reported_usd ?? event.total_cost_usd) : null;
  const origin = coverage?.origins?.[0] ?? null;
  const packed = [
    ...COLUMNS.map((column) => event[column]),
    usd,
    event.timestamp,
    event.conversation_count,
    origin,
    event.model_calls,
  ];
  const needsExplicitCoverage = Boolean(
    coverage && (
      (coverage.reported_events > 0 && coverage.missing_events > 0) ||
      coverage.reported_events > 1 ||
      coverage.missing_events > 1 ||
      coverage.origins.length > 1
    ),
  );
  if (needsExplicitCoverage) packed.push(JSON.stringify(coverage));
  return packed;
}

function unpackEvent(key, values) {
  const { rawId, turnId, model } = rowKeyParts(key);
  const [usd, timestamp, count, origin, calls, packedCoverage] = values.slice(COLUMNS.length);
  const event = Object.fromEntries(COLUMNS.map((column, i) => [column, values[i]]));
  let costCoverage = null;
  if (typeof packedCoverage === "string" && packedCoverage) {
    try { costCoverage = normalizeCostCoverage(JSON.parse(packedCoverage)); } catch {}
  }
  if (!costCoverage) {
    costCoverage = eventCostCoverage(event, usd, origin, origin === "grok_allocated");
  }
  return {
    ...event,
    model,
    timestamp,
    conversation_count: count,
    model_calls: calls,
    eventId: rawId,
    baseTurnId: turnId,
    billable_total_tokens: event.total_tokens,
    total_cost_usd: costCoverage.reported_usd ?? (usd ?? 0),
    cost_coverage: costCoverage,
  };
}

function collectGrokAgentHostTurnOwners(offsets) {
  const owners = new Map();
  for (const [usagePath, entry] of Object.entries(offsets || {})) {
    if (!isGrokAgentHostOffset(entry)) continue;
    for (const key of Object.keys(entry.rows || {})) {
      const { turnId } = rowKeyParts(key);
      if (!owners.has(turnId)) owners.set(turnId, usagePath);
    }
  }
  return owners;
}

// A sync timestamp (updatedAt) is not a usage timestamp. In particular a
// passive refresh of 1.x logs after upgrading must not swallow new turns.
function resolveLegacyCutoffMs(previousEntry, legacySnapshot) {
  if (isGrokAgentHostOffset(previousEntry)) return previousEntry.legacyCutoffMs ?? null;
  const cutoff = Date.parse(legacySnapshot?.lastEventTimestamp || "");
  return Number.isFinite(cutoff) ? cutoff : null;
}

// Same result shape as the 1.x updates.jsonl reader. `turnOwners` maps a turn to
// the file that counted it and is updated in place.
function readGrokAgentHostTokenEvents(session, previousEntry, options = {}) {
  const {
    extractEvents,
    legacyCutoffMs = null,
    turnOwners = new Map(),
    knownOffsets = null,
    canChildTakeOver = null,
    requireOffset = false,
  } = options;
  const previous = isGrokAgentHostOffset(previousEntry) ? previousEntry : null;
  const failed = { turnEvents: [], contextEvents: [], offsetEntry: previous, readFailed: true };
  if (session.metaUnreadable || (requireOffset && !previous)) return failed;
  const turns = options.turns === undefined ? readGrokAgentHostTurns(session.updatesPath) : options.turns;
  if (!turns) return failed;

  const rows = { ...(previous?.rows || {}) };
  const replacedChildren = new Set(Array.isArray(previous?.replacedChildren) ? previous.replacedChildren : []);
  const priorByTurn = new Map();
  const conversations = new Set();
  const countedModels = new Set();
  for (const [key, values] of Object.entries(rows)) {
    const { rawId, turnId, model } = rowKeyParts(key);
    if (!priorByTurn.has(rawId)) priorByTurn.set(rawId, new Map());
    priorByTurn.get(rawId).set(key, unpackEvent(key, values));
    if (!childRollupSessionId(rawId)) conversations.add(turnId);
    countedModels.add(`${turnId}|${model}`);
  }
  const turnEvents = [];
  const retractions = [];
  const seen = new Set();
  for (const turn of turns) {
    if (isInheritedTurn(turn, session.createdAtMs)) continue;
    if (legacyCutoffMs != null && turn.endedAtMs != null) {
      if (turn.endedAtMs <= legacyCutoffMs) continue;
      // Only tolerate clock skew for a matching last event. A new short turn
      // immediately after the upgrade is otherwise indistinguishable by time.
      if (turn.endedAtMs <= legacyCutoffMs + LEGACY_CUTOFF_TOLERANCE_MS &&
          options.legacyTurnId === turn.baseTurnId) continue;
    }
    const owner = turnOwners.get(turn.baseTurnId);
    if (owner && owner !== session.updatesPath) continue;
    if (seen.has(turn.turnId)) continue;
    const childId = childRollupSessionId(turn.turnId);
    if (childId && (
      replacedChildren.has(childId) ||
      childSessionHasUsage(session, childId, extractEvents, knownOffsets, canChildTakeOver)
    )) {
      replacedChildren.add(childId);
      const prior = priorByTurn.get(turn.turnId);
      if (prior) {
        for (const [key, old] of prior) {
          retractions.push(old);
          delete rows[key];
        }
      }
      continue;
    }
    const events = extractTurnEvents(turn, extractEvents);
    if (!isAdmissibleTurn(turn, events)) continue;
    const prior = priorByTurn.get(turn.turnId) || new Map();
    const total = events.reduce((sum, event) => sum + event.total_tokens, 0);
    const priorTotal = [...prior.values()].reduce((sum, event) => sum + event.total_tokens, 0);
    // Do not erase an earlier complete turn during a partial snapshot rewrite.
    if (total < priorTotal) continue;
    seen.add(turn.turnId);
    turnOwners.set(turn.baseTurnId, session.updatesPath);
    if (!childId) conversations.add(turn.baseTurnId);
    for (const event of events) {
      const key = `${turn.turnId}|${event.model}`;
      const old = prior.get(key);
      prior.delete(key);
      const conversation = `${turn.baseTurnId}|${event.model}`;
      const reportedCalls = Number.isInteger(event.model_calls) && event.model_calls > 0
        ? event.model_calls
        : null;
      // Align bucket-level `conversation_count` with other providers' per-API-call
      // semantics (rendered as "N requests" in the dashboard) whenever Grok 2.x
      // reports `modelCalls`, including subagent child rollups so replacing a
      // parent rollup with the child's own usage.json leaves the total invariant.
      // Fall back to turn-level counting only when `modelCalls` is absent.
      event.conversation_count = reportedCalls
        ?? (childId ? 0 : (old?.conversation_count ?? (countedModels.has(conversation) ? 0 : 1)));
      countedModels.add(conversation);
      if (old && old.total_tokens === event.total_tokens && isCostReported(old) && !isCostReported(event)) {
        event.total_cost_usd = old.total_cost_usd;
        event.cost_coverage = old.cost_coverage;
      }
      const packed = packEvent(event);
      const priorRow = rows[key];
      if (old && priorRow && priorRow.length === packed.length && packed.every((v, i) => v === priorRow[i])) continue;
      if (old) retractions.push(old);
      rows[key] = packed;
      turnEvents.push(event);
    }
    // A turn may initially have only a primary model, and later an exact
    // modelUsage split. Other turns missing from a truncated file stay intact.
    for (const [key, old] of prior) {
      retractions.push(old);
      delete rows[key];
    }
  }
  return {
    turnEvents,
    retractions,
    messageCount: conversations.size,
    contextEvents: [],
    offsetEntry: {
      format: GROK_AGENT_HOST_FORMAT,
      legacyCutoffMs,
      legacyTurnId: options.legacyTurnId,
      rows,
      ...(replacedChildren.size ? { replacedChildren: [...replacedChildren].sort() } : {}),
    },
  };
}

module.exports = {
  GROK_AGENT_HOST_FORMAT,
  META_FILENAME,
  TALLY_FILENAME,
  resolveGrokAgentHostRoot,
  isGrokAgentHostUsagePath,
  isGrokAgentHostOffset,
  readGrokAgentHostMeta,
  listGrokAgentHostUsageFiles,
  resolveGrokAgentHostSessions,
  readGrokAgentHostTurns,
  isInheritedTurn,
  extractTurnEvents,
  unpackEvent,
  collectGrokAgentHostTurnOwners,
  resolveLegacyCutoffMs,
  readGrokAgentHostTokenEvents,
};
