"use strict";

// The desktop export is account-wide; agent-host usage is per device. Never
// infer overlap from the product name, a quota pool or a half-hour total.
const { createHash } = require("node:crypto");
const path = require("node:path");
const { COST_TOKEN_FIELDS, mergeCostCoverage } = require("./cost-provenance");
const { isGrokAgentHostOffset, unpackEvent } = require("./grok-agent-host");

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const COUNTERS = [...COST_TOKEN_FIELDS, "total_tokens", "billable_total_tokens", "conversation_count"];

function fingerprint(session, turn, timestamp, model, row) {
  // The export folds reasoning into output. Match every component before
  // aggregation, and persist no raw account or request identifier.
  return createHash("sha256").update(JSON.stringify([
    session, turn, Date.parse(timestamp), model, row.input_tokens, row.cached_input_tokens,
    row.cache_creation_input_tokens, row.output_tokens + row.reasoning_output_tokens, row.total_tokens,
  ])).digest("base64url");
}

function cursorMirrorKey(record, row) {
  const { sessionId = "", turnId = "", client = "", model } = record;
  if ((!sessionId && !turnId) || !model || model === "unknown" || record.remote ||
      /bot|automation|cloud/i.test(`${model} ${record.kind}`) ||
      (client && !/^(?:(?:grok(?: build)?|cursor) )?cli$/i.test(client))) return null;
  // Older exports lack IDs. A session ID alone additionally needs explicit
  // CLI attribution. If both IDs are present, both must agree.
  if ((sessionId && !UUID.test(sessionId)) || (turnId && !UUID.test(turnId)) ||
      (!turnId && !client) || !row.total_tokens || record.totalTokens !== row.total_tokens ||
      !/T\d\d:\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/i.test(record.date)) return null;
  return fingerprint(sessionId, turnId, record.date, model, row);
}

// Called after either parser, including scoped hook syncs. Only the export
// range actually rebuilt by the Cursor parser replaces its evidence.
function refreshGrokMirrors({ hourlyState, offsets, touchedBuckets, hourFor, initTotals, addTotals, codingBillingFrom = null }) {
  const buckets = hourlyState.buckets;
  const previous = new Set();
  const evidence = new Map();
  for (const [key, bucket] of Object.entries(buckets)) {
    if (bucket?.cursorMirror) previous.add(key);
    if (!bucket?.grokCandidates || !key.startsWith("cursor|")) continue;
    const suffix = key.slice("cursor|".length);
    const sep = suffix.lastIndexOf("|");
    const hourStart = sep >= 0 ? suffix.slice(sep + 1) : "";
    // Hours covered by codingBillingFrom suppress Cursor coding rows in
    // combined reports and cloud uploads; never also attach cursorMirror there.
    if (codingBillingFrom && hourStart && hourStart >= codingBillingFrom) continue;
    for (const id of bucket.grokCandidates) {
      evidence.set(id, evidence.has(id) ? null : suffix);
    }
  }
  const next = new Map();
  if (evidence.size) {
    const matches = new Map();
    for (const [file, offset] of Object.entries(offsets || {})) {
      if (!isGrokAgentHostOffset(offset)) continue;
      const session = path.basename(path.dirname(file));
      for (const [key, values] of Object.entries(offset.rows)) {
        const event = unpackEvent(key, values);
        if (!event.singleCall || !UUID.test(event.baseTurnId)) continue;
        const suffix = `${event.model}|${hourFor(event.timestamp)}`;
        for (const [s, t] of [[session, event.baseTurnId], ["", event.baseTurnId], [session, ""]]) {
          const id = fingerprint(s, t, event.timestamp, event.model, event);
          if (evidence.get(id) !== suffix) continue;
          matches.set(id, matches.has(id) ? null : { event, suffix });
          break;
        }
      }
    }
    for (const match of matches.values()) {
      if (!match) continue;
      const key = `grok|${match.suffix}`;
      if (!buckets[key]?.totals) continue;
      if (!next.has(key)) next.set(key, initTotals());
      addTotals(next.get(key), match.event);
    }
  }
  for (const key of new Set([...previous, ...next.keys()])) {
    const bucket = buckets[key];
    const mirror = next.get(key);
    if (JSON.stringify(bucket.cursorMirror) === JSON.stringify(mirror)) continue;
    if (mirror) bucket.cursorMirror = mirror;
    else delete bucket.cursorMirror;
    touchedBuckets.add(key);
  }
}

// Keep the account row canonical across machines. Only remove the matched
// portion from the device contribution in combined reports / uploads. Local
// personal views and device exports still see the complete original ledger.
function withoutAccountMirror(row, { codingBillingFrom = null } = {}) {
  if (row.source !== "grok" || !row.cursor_mirror) return row;
  const { cursor_mirror: mirror, ...net } = row;
  // Once codingBillingFrom takes over, Cursor coding rows for this hour are
  // already suppressed/zeroed on upload. Subtracting cursor_mirror from Grok
  // too would double-deduct those tokens.
  if (codingBillingFrom && String(row.hour_start || "") >= codingBillingFrom) return net;
  if (COUNTERS.some(k => !Number.isSafeInteger(mirror[k]) || mirror[k] < 0 || mirror[k] > net[k])) return net;
  if (net.cost_coverage) {
    mergeCostCoverage(net, mirror, -1);
    if (!net.cost_coverage.reported_events) net.cost_coverage.origins = [];
  }
  for (const key of COUNTERS) net[key] -= mirror[key];
  net.total_cost_usd = Math.max(0, Math.round((net.total_cost_usd - mirror.total_cost_usd) * 1e10) / 1e10);
  return net;
}

module.exports = { cursorMirrorKey, refreshGrokMirrors, withoutAccountMirror };
