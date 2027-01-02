"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { COST_TOKEN_FIELDS } = require("./cost-provenance");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");
const { wslUncRoot } = require("./wsl-probe");

// The Electron profile is separate from both the legacy local.db and the
// international edition. Follow the installation selected for the transcript.
function resolveQoderCnMainDbPath({
  home = os.homedir(), env = process.env, platform = process.platform, projectsDir,
} = {}) {
  const override = env.TOKENTRACKER_QODER_CN_MAIN_DB_PATH?.trim();
  if (override) return path.resolve(override);
  const bundle = "com.qodercn.app.stable";
  if (wslUncRoot(projectsDir)) {
    return path.win32.resolve(projectsDir, "..", "..", ".config", bundle, "main.sqlite");
  }
  const base = platform === "win32" ? env.APPDATA || path.join(home, "AppData", "Roaming")
    : platform === "darwin" ? path.join(home, "Library", "Application Support")
      : path.join(home, ".config");
  return path.join(base, bundle, "main.sqlite");
}

// Qoder CN 0.6.x writes cumulative snapshots, sometimes only when the user
// hovers over a reply. Re-read on every sync, including rows updated in place.
// Only the join key and total leave SQLite, never the message payload.
async function readQoderCnTurnTotals(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const options = { label: "Qoder CN turns", readOnly: true, throwOnReadFailure: true };
  try {
    const columns = await readSqliteJsonRowsAsync(dbPath, "PRAGMA table_info(chat_session_messages)", options);
    const names = new Set(columns.map(column => column.name));
    if (!names.has("turn_total_tokens")) return null;
    const keys = [];
    if (names.has("turn_credits_request_set_id")) keys.push("NULLIF(trim(turn_credits_request_set_id), '')");
    if (names.has("payload_json")) {
      keys.push("CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.requestSetId') END");
    }
    if (!keys.length) return null;
    const requestSet = keys.length === 1 ? keys[0] : `coalesce(${keys.join(", ")})`;
    const rows = await readSqliteJsonRowsAsync(dbPath, `
      SELECT ${requestSet} AS request_set_id, turn_total_tokens
      FROM chat_session_messages
      WHERE turn_total_tokens BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
    `, options);
    // readSqliteJsonRowsAsync returns [] when the file vanished, even with
    // throwOnReadFailure. An empty successful query is an empty Map; a query
    // that never ran must stay null so prior unsplit totals are preserved.
    if (!rows.length && !fs.existsSync(dbPath)) return null;
    const totals = new Map();
    for (const row of rows) {
      const id = typeof row.request_set_id === "string" && row.request_set_id.trim();
      const tokens = row.turn_total_tokens;
      if (id && Number.isSafeInteger(tokens) && tokens > 0) {
        totals.set(id, Math.max(totals.get(id) || 0, tokens));
      }
    }
    return totals;
  } catch {
    // A locked or unreadable optional DB must not erase a previous total or
    // prevent the transcript from reporting new precise usage.
    return null;
  }
}

// Tool results are also type=user. Propagate the originating request set
// down each parent chain, including through rows that carry no usage.
function trackQoderCnRequestSet(byUuid, record) {
  const direct = typeof record?.requestSetId === "string" && record.requestSetId.trim();
  const id = direct || byUuid.get(record?.parentUuid);
  if (id && record?.uuid) byUuid.set(record.uuid, id);
  return id;
}

function qoderCnTurnTokens(turnTotals, requestSetId, previous) {
  if (turnTotals) return turnTotals.get(requestSetId) || 0;
  // Only a previous unsplit total can have come from SQLite. Never carry
  // over a precise JSONL count that has since been corrected.
  const old = previous?.totals;
  return old?.total_tokens && !COST_TOKEN_FIELDS.some(key => old[key]) ? old.total_tokens : 0;
}

function applyQoderCnTurnTotals(messages) {
  const groups = new Map();
  for (const [key, row] of messages) {
    if (!row.requestSetId) continue;
    let group = groups.get(row.requestSetId);
    if (!group) {
      group = { requestSetId: row.requestSetId, calls: new Map(), hasTokens: false, tokens: 0, response: null };
      groups.set(row.requestSetId, group);
    }
    if (row.totals.total_tokens > 0) group.hasTokens = true;
    if (!row.isMainSession) continue;
    group.tokens ||= row.turnTokens;
    // A turn total proves the call happened, but doesn't turn every empty
    // streaming fragment into a call. Use at most one if JSONL admits none.
    if (row.turnOnly) {
      group.empty = { key, row };
      messages.delete(key);
      continue;
    }
    // One call may produce separate thinking, text and tool_use records.
    // Keep independent calls in the set, preferring a precise fragment.
    if (row.requestId) {
      const priorKey = group.calls.get(row.requestId);
      if (priorKey) {
        if (messages.get(priorKey).totals.total_tokens && !row.totals.total_tokens) {
          messages.delete(key);
          continue;
        }
        messages.delete(priorKey);
      }
      group.calls.set(row.requestId, key);
    }
    group.response = row;
  }
  const credited = new Set();
  for (const group of groups.values()) {
    if (!group.tokens || group.hasTokens) continue;
    if (!group.response) {
      group.response = group.empty.row;
      messages.set(group.empty.key, group.response);
    }
    // Attribute the whole turn once, at its final main response. There is
    // no evidence for an input/output split, cache attribution or USD cost.
    group.response.totals.total_tokens = group.tokens;
    group.response.totals.billable_total_tokens = group.tokens;
    credited.add(group.requestSetId);
  }
  return credited;
}

module.exports = {
  resolveQoderCnMainDbPath,
  readQoderCnTurnTotals,
  trackQoderCnRequestSet,
  qoderCnTurnTokens,
  applyQoderCnTurnTotals,
};
