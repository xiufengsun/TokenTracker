#!/usr/bin/env node
/* eslint-disable no-console */

// Read-only audit of the Doubao desktop app's persisted context usage.
//
// The app's IndexedDB LevelDB stores — write-ahead logs, SSTables and the
// im-sdk write journal layered on top — hold the client-reported
// context_window_usage figure for every model call (see
// docs/doubao-agent-estimate.md). This helper decodes them via
// src/lib/doubao-idb.js and prints every distinct per-call figure plus
// per-conversation totals. It never opens a database for writing and never
// touches the running app.

const path = require("node:path");

const {
  harvestDoubaoIdbStore,
  resolveDoubaoIdbStoreDiscovery,
  usageSignature,
} = require("../src/lib/doubao-idb");

// One billed model call = one distinct (session, message, usage figure). The
// same figure replayed by a recycled log or re-journaled by im-sdk is the same
// call; a new figure on the same message is the next call of the agent loop.
function dedupEvents(events) {
  const seen = new Set();
  const unique = [];
  for (const event of events) {
    const key = `${event.sessionId}|${event.messageId}|${usageSignature(event.usage)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(event);
  }
  return unique;
}

function conversationKey(event) {
  return event.conversationId || `sid:${event.sessionId}`;
}

function eventTotal(event) {
  const usage = event.usage;
  return usage.systemPrompt + usage.messages + usage.skills + usage.tools;
}

// Group deduped calls into per-conversation summaries. Pure: no I/O.
function summarizeConversations(calls) {
  const byKey = new Map();
  for (const call of calls) {
    const key = conversationKey(call);
    let conv = byKey.get(key);
    if (!conv) {
      conv = {
        conversationId: key,
        sources: new Set(),
        calls: 0,
        rounds: new Set(),
        inputTokens: 0,
        firstMs: null,
        lastMs: null,
      };
      byKey.set(key, conv);
    }
    conv.sources.add(call.source);
    conv.calls += 1;
    if (call.round !== null) conv.rounds.add(call.round);
    conv.inputTokens += eventTotal(call);
    if (call.createTimeMs !== null) {
      if (conv.firstMs === null || call.createTimeMs < conv.firstMs) conv.firstMs = call.createTimeMs;
      if (conv.lastMs === null || call.createTimeMs > conv.lastMs) conv.lastMs = call.createTimeMs;
    }
  }
  return [...byKey.values()]
    .map((conv) => ({
      conversationId: conv.conversationId,
      sources: [...conv.sources].sort(),
      calls: conv.calls,
      rounds: conv.rounds.size,
      inputTokens: conv.inputTokens,
      firstMs: conv.firstMs,
      lastMs: conv.lastMs,
    }))
    .sort((a, b) => (b.lastMs ?? 0) - (a.lastMs ?? 0) || b.inputTokens - a.inputTokens);
}

function storeSource(storeDir) {
  return path
    .basename(storeDir)
    .replace(/\.indexeddb\.leveldb$/, "")
    .replace(/_\d+$/, "");
}

// Full one-shot harvest of the given store directories: a fresh cursor state
// rescans every write-ahead log from byte zero and every SSTable once, and the
// dedup keeps a call journaled by several stores billed exactly once.
function auditStores(storeDirs, initialErrors = []) {
  const tagged = [];
  const errors = Array.isArray(initialErrors) ? [...initialErrors] : [];
  for (const storeDir of storeDirs) {
    const source = storeSource(storeDir);
    const diagnostics = [];
    const events = harvestDoubaoIdbStore(storeDir, {}, Date.now(), { diagnostics });
    for (const diagnostic of diagnostics) {
      errors.push({ source, storeDir, ...diagnostic });
    }
    for (const event of events) {
      tagged.push({ ...event, source, total: eventTotal(event) });
    }
  }
  const calls = dedupEvents(tagged).sort(
    (a, b) =>
      conversationKey(a).localeCompare(conversationKey(b)) ||
      (a.round ?? -1) - (b.round ?? -1) ||
      (a.createTimeMs ?? 0) - (b.createTimeMs ?? 0) ||
      eventTotal(a) - eventTotal(b),
  );
  return { calls, conversations: summarizeConversations(calls), errors };
}
function formatTime(ms) {
  return ms === null ? "-" : new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

function printErrors(errors) {
  for (const error of errors) {
    const scope = error.scope ? `${error.scope} ` : "";
    const where = error.path || error.storeDir || "";
    const detail = error.code ? `${error.code}: ${error.message}` : error.message;
    console.error(`Error reading Doubao store (${scope}${where}): ${detail}`);
  }
}

function printReport({ calls, conversations, errors = [] }) {
  printErrors(errors);
  if (calls.length === 0) {
    if (errors.length > 0) {
      console.error(
        "No readable persisted context_window_usage records found; the audit is incomplete because some stores could not be read.",
      );
    } else {
      console.log("No persisted context_window_usage records found.");
    }
    return;
  }
  const inputTotal = calls.reduce((sum, call) => sum + call.total, 0);
  console.log(
    `calls ${calls.length}  conversations ${conversations.length}  input tokens ${inputTotal.toLocaleString("en-US")}`,
  );
  if (errors.length > 0) {
    console.error(`Warning: ${errors.length} read error(s); the audit may be incomplete.`);
  }
  console.log();
  console.log(
    [
      "conversation".padEnd(24),
      "calls".padStart(5),
      "rounds".padStart(7),
      "input tokens".padStart(13),
      "first call".padStart(17),
      "last call".padStart(17),
    ].join("  "),
  );
  for (const conv of conversations) {
    console.log(
      [
        conv.conversationId.padEnd(24),
        String(conv.calls).padStart(5),
        String(conv.rounds).padStart(7),
        conv.inputTokens.toLocaleString("en-US").padStart(13),
        formatTime(conv.firstMs).padStart(17),
        formatTime(conv.lastMs).padStart(17),
      ].join("  ") + `  [${conv.sources.join(", ")}]`,
    );
  }
  console.log();
  console.log(
    [
      "source".padEnd(32),
      "conversation".padEnd(24),
      "round".padStart(5),
      "system".padStart(7),
      "messages".padStart(9),
      "skills".padStart(7),
      "tools".padStart(7),
      "total".padStart(8),
      "time".padStart(17),
    ].join("  "),
  );
  for (const call of calls) {
    const usage = call.usage;
    console.log(
      [
        call.source.padEnd(32),
        conversationKey(call).padEnd(24),
        String(call.round ?? "-").padStart(5),
        usage.systemPrompt.toLocaleString("en-US").padStart(7),
        usage.messages.toLocaleString("en-US").padStart(9),
        usage.skills.toLocaleString("en-US").padStart(7),
        usage.tools.toLocaleString("en-US").padStart(7),
        call.total.toLocaleString("en-US").padStart(8),
        formatTime(call.createTimeMs).padStart(17),
      ].join("  "),
    );
  }
}

function parseArgs(argv) {
  const args = { json: false, dir: "", store: "" };
  for (const arg of argv) {
    if (arg === "--json") args.json = true;
    else if (arg.startsWith("--dir=")) args.dir = arg.slice("--dir=".length);
    else if (arg.startsWith("--store=")) args.store = arg.slice("--store=".length);
    else {
      console.error(`Unknown argument: ${arg}`);
      console.error(
        "Usage: node scripts/doubao-usage-audit.cjs [--json] [--dir=<IndexedDB root>] [--store=<name substring>]",
      );
      process.exit(2);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = { ...process.env };
  if (args.dir) env.TOKENTRACKER_DOUBAO_INDEXEDDB = args.dir;
  const discovery = resolveDoubaoIdbStoreDiscovery(env);
  let storeDirs = discovery.dirs;
  if (args.store) {
    storeDirs = storeDirs.filter((dir) => path.basename(dir).includes(args.store));
  }
  const discoveryErrors = [];
  for (const entry of discovery.errors) {
    const targetPath = entry.path || "";
    if (args.store && !path.basename(targetPath).includes(args.store)) continue;
    discoveryErrors.push({
      source: storeSource(targetPath),
      storeDir: targetPath,
      ...entry,
    });
  }
  if (storeDirs.length === 0 && discoveryErrors.length === 0) {
    console.error(
      args.store
        ? `No Doubao IndexedDB store matching "${args.store}" found; pass --dir=<IndexedDB root> or set TOKENTRACKER_DOUBAO_INDEXEDDB.`
        : "No Doubao IndexedDB stores found; pass --dir=<IndexedDB root> or set TOKENTRACKER_DOUBAO_INDEXEDDB.",
    );
    process.exit(1);
  }
  const report = auditStores(storeDirs, discoveryErrors);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  if (report.errors.length > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = {
  dedupEvents,
  conversationKey,
  summarizeConversations,
  printReport,
  auditStores,
};
