"use strict";

// Metadata-only adapters for session-scoped files whose token normalization is
// already implemented by the usage collector. Scratch queues are private,
// transient and contain counters only, never session text or account secrets.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const readline = require("node:readline");
const rollout = require("./rollout");
const { resolveTraeDbPaths, readTraeUsageRows } = require("./trae-db");
const { normalizeTraeUsage, normalizeTraeModel, traeTimestamp } = require("./trae-usage");
const omoAdapter = require("./session-omo-adapter");
const qoderAdapter = require("./session-qoder-adapter");
const kiroAdapter = require("./session-kiro-adapter");
const { buildDevinUsageEvents } = require("./devin-usage");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");
const { mergeCostCoverage } = require("./cost-provenance");

const MACHINE_HOME = os.homedir();
const isMachineHome = (home) => path.resolve(home) === path.resolve(MACHINE_HOME);
const SOURCES = ["gemini", "droid", "reasonix", "roocode", "kilo-code", "cline", "muse", "command-code", "craft", "workbuddy", "workbuddy-ai", "goose", "hermes", "devin", "openclaw", "deepai", "free-pi", "prime-agent", "minimax-code", "codebuddy", "zed", "trae", "copilot", "unsloth", "omo", "qoder", "qoder-cn", "kiro"];
const COUNTERS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const empty = () => Object.fromEntries(COUNTERS.map((key) => [key, 0]));
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
const iso = (value) => Number.isFinite(Date.parse(value || "")) ? new Date(value).toISOString() : null;
const string = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
const add = (target, row) => {
  for (const key of COUNTERS) target[key] += Math.max(0, Number(row[key]) || 0);
  mergeCostCoverage(target, row);
};
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
function optionalJson(file) {
  try { return json(file); } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}
// Activity time uses the same 30-minute idle gap as the dedicated session
// scanners: it describes observed activity span, never request latency.
const ACTIVE_GAP_MS = 30 * 60 * 1000;
const PI_MIN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const PI_MAX_TIMESTAMP_MS = 8.64e15;
function activeMsFromTimes(times) {
  const ordered = [...new Set(times)].filter(Number.isFinite).sort((a, b) => a - b);
  let ms = 0;
  for (let i = 1; i < ordered.length; i++) {
    const gap = ordered[i] - ordered[i - 1];
    if (gap > 0 && gap <= ACTIVE_GAP_MS) ms += gap;
  }
  return ms;
}
async function forEachJsonLine(file, visit) {
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    let lineNo = 0;
    for await (const line of reader) {
      lineNo++;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (item && typeof item === "object" && !Array.isArray(item)) visit(item, lineNo);
    }
  } finally { reader.close(); input.destroy(); }
}
function epochMs(value) {
  const valueIso = epoch(value);
  const ms = valueIso ? Date.parse(valueIso) : NaN;
  return Number.isFinite(ms) ? ms : null;
}
function piTimestampMs(entry, message) {
  const direct = Number(message?.timestamp);
  if (Number.isFinite(direct) && direct >= PI_MIN_TIMESTAMP_MS && direct <= PI_MAX_TIMESTAMP_MS) return direct;
  if (typeof entry?.timestamp === "string" && entry.timestamp) {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed) && parsed >= PI_MIN_TIMESTAMP_MS) return parsed;
  }
  return null;
}
function canonicalFiles(files) {
  const seen = new Set();
  return files.map((file) => typeof file === "string" ? file : (file.filePath || file.path)).filter(Boolean).sort().filter((file) => {
    let canonical;
    try { canonical = fs.realpathSync(file); } catch { canonical = path.resolve(file); }
    if (seen.has(canonical)) return false;
    seen.add(canonical);
    return true;
  });
}
function rawDependencies(source, files) {
  if (source === "omo") return omoAdapter.dependencies(files);
  if (source === "kiro") return kiroAdapter.dependencies(files);
  if (source === "qoder" || source === "qoder-cn") return qoderAdapter.dependencies(files).flatMap(file => /\.(?:db|sqlite|sqlite3)$/i.test(file) ? [file,file+"-shm"] : [file]);
  return files.flatMap((file) => {
    if (/\.(?:db|sqlite|sqlite3)$/i.test(file)) return [file, file + "-wal", file + "-shm"];
    if (source === "reasonix") return [file, file.replace(/\.telemetry\.json$/, ".meta")];
    if (source === "droid") return [file, file.replace(/\.settings\.json$/, ".jsonl")];
    if (source === "roocode" || source === "kilo-code") return [file, path.join(path.dirname(file), "api_conversation_history.json")];
    if (source === "cline") return [file, file.replace(/\.messages\.json$/, ".json")];
    return [file];
  });
}
// Every derived companion is confined to the exact primary directory. Do
// not follow a symlink/junction, even if a companion points inside HOME.
function safeCompanion(primary, candidate) {
  try {
    const parent = fs.realpathSync(path.dirname(primary));
    const expected = path.join(parent, path.basename(candidate));
    if (path.dirname(path.resolve(candidate)) !== path.dirname(path.resolve(primary))) return false;
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      const real = fs.realpathSync(candidate);
      return path.relative(expected, real) === "";
    } catch (error) {
      return error.code === "ENOENT"; // absent optional companion is safe
    }
  } catch { return false; }
}
// The operating system may give HOME through an ancestor alias (e.g. macOS
// /var -> /private/var, or a Windows junction). Resolve only that trusted
// anchor, then compare the expected lexical descendant with the real file.
// A link introduced *below* HOME still changes the expected path and is
// rejected, even when it points elsewhere inside HOME. For an explicitly
// configured external real-machine path retain the original strict check.
function primarySafe(file, home, allowOutside = !home || isMachineHome(home)) {
  try {
    const lexical = path.resolve(file);
    const real = fs.realpathSync(file);
    const same = (a, b) => path.relative(a, b) === "";
    const inside = (rel) => rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
    if (!fs.statSync(file).isFile()) return false;
    if (!home) return same(lexical, real);
    const lexicalHome = path.resolve(home);
    const canonicalHome = fs.realpathSync(home);
    const rel = path.relative(lexicalHome, lexical);
    if (inside(rel)) return same(path.resolve(canonicalHome, rel), real);
    // Other adapters may already have returned the canonical spelling.
    // Still require an ordinary path and enforce the fixture boundary.
    if (inside(path.relative(canonicalHome, lexical))) return same(lexical, real);
    return allowOutside && same(lexical, real);
  } catch { return false; }
}
function rejectedDependencies(source, files) {
  return files.flatMap(file => rawDependencies(source, [file]).filter(dep => dep !== file && !safeCompanion(file, dep)));
}
function dependencyGuardKey(source, files) {
  return hash(JSON.stringify(rejectedDependencies(source, files).sort()));
}
function dependencies(source, files) {
  return files.flatMap(file => rawDependencies(source, [file]).filter(dep => !dep.endsWith("-shm") && (dep === file || safeCompanion(file, dep))));
}
async function discoverAdditionalSessions(home, env, { machineHome = MACHINE_HOME } = {}) {
  const realHome = path.resolve(home) === path.resolve(machineHome);
  // Fixture home must not inherit live environment overrides or Windows/WSL
  // install discovery from the logged-in machine.
  const localEnv = realHome ? env : {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"), TOKENTRACKER_WSL: "native-only", TOKENTRACKER_WSL_MODE: "native-only",
    TOKENTRACKER_OPENCLAW_HOME: path.join(home, ".openclaw"),
    CODEBUDDY_HOME: path.join(home, ".codebuddy"),
    WORKBUDDY_HOME: path.join(home, ".workbuddy"), WORKBUDDY_AI_HOME: path.join(home, ".workbuddy-ai"),
    TOKENTRACKER_MUSE_HOME: path.join(home, ".local", "share", "muse"),
    TOKENTRACKER_ZED_DB: path.join(home, ".local", "share", "zed", "threads.db"),
    TOKENTRACKER_COMMANDCODE_HOME: path.join(home, ".commandcode"),
  };
  const discovered = {};
  const failures = [];
  const resolvers = {
    gemini: () => rollout.listGeminiSessionFiles(path.join(realHome && env.GEMINI_HOME || path.join(home, ".gemini"), "tmp")),
    droid: () => rollout.listDroidSettingsFiles(localEnv),
    reasonix: () => rollout.resolveReasonixTelemetryFiles(localEnv),
    roocode: () => rollout.resolveRoocodeTaskFiles(localEnv),
    "kilo-code": () => rollout.resolveKilocodeTaskFiles(localEnv),
    cline: () => rollout.resolveClineSessionFiles(localEnv),
    muse: () => rollout.resolveMuseSessionFiles(localEnv),
    craft: () => rollout.resolveCraftSessionFiles(localEnv),
    workbuddy: () => workbuddyFiles(localEnv, "workbuddy"),
    "workbuddy-ai": () => workbuddyFiles(localEnv, "workbuddy-ai"),
    goose: () => { const db = rollout.resolveGooseDbPath(localEnv); return db && fs.existsSync(db) ? [db] : []; },
    hermes: () => { const root = realHome ? rollout.resolveHermesPath(localEnv) : path.join(home, ".hermes"); if (!root) return []; const paths = rollout.resolveAllHermesDBPaths({ hermesPath: root }); return [paths.default, ...Object.values(paths.profiles)].filter(Boolean); },
    devin: () => { const db = rollout.resolveDevinDbPath(localEnv); return db && fs.existsSync(db) ? [db] : []; },
    openclaw: () => rollout.resolveOpenclawSessionFiles(localEnv),
    deepai: () => rollout.resolveDeepaiCodeSessionFiles(localEnv),
    "free-pi": () => rollout.resolveFreePiSessionFiles(localEnv),
    "prime-agent": () => rollout.resolvePrimeAgentSessionFiles(localEnv),
    "minimax-code": () => rollout.resolveMinimaxCodeSessionFiles(localEnv),
    codebuddy: () => rollout.resolveCodebuddyProjectFiles(localEnv).filter((entry) => typeof entry === "string" && entry.endsWith(".jsonl")),
    zed: () => { const file = rollout.resolveZedDbPath(localEnv); return file && fs.existsSync(file) ? [file] : []; },
    trae: () => resolveTraeDbPaths(localEnv, { home }),
    copilot: () => rollout.resolveCopilotSessionStorePaths(localEnv).filter((file) => fs.existsSync(file)),
    unsloth: () => { const file = rollout.resolveUnslothDbPath(localEnv); return file && fs.existsSync(file) ? [file] : []; },
    omo: () => omoAdapter.discover(home, localEnv, { machineHome }),
    kiro: () => kiroAdapter.discover(home, localEnv, { machineHome }),
    qoder: () => qoderAdapter.discover(home, localEnv, { machineHome, source: "qoder" }),
    "qoder-cn": () => qoderAdapter.discover(home, localEnv, { machineHome, source: "qoder-cn" }),
    "command-code": () => rollout.resolveCommandCodeSessionFiles(localEnv),
  };
  for (const source of SOURCES) {
    try {
      const values = (await resolvers[source]()).map(file => typeof file === "string" ? file : (file.filePath || file.path)).filter(Boolean);
      const files = values.filter(file => primarySafe(file, home, realHome));
      if (files.length !== values.length) failures.push({path:source,error:"SESSION_PATH_OUTSIDE_SOURCE"});
      discovered[source] = canonicalFiles(files);
    }
    catch (error) { discovered[source] = []; failures.push({ path: source, error: error.code || "SESSION_DISCOVERY_FAILED" }); }
  }
  return { discovered, failures, env: localEnv };
}

// Read the actual session header, not an inferred account id or a prompt.
async function firstJsonLine(file) {
  const input = fs.createReadStream(file, { encoding: "utf8", end: 1024 * 1024 - 1 });
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      return JSON.parse(line);
    }
    return {};
  } finally { reader.close(); input.destroy(); }
}
// CodeBuddy records may open with a topic line that has no sessionId; scan
// until the first real sessionId/cwd instead of trusting only line 1.
async function codebuddyIdentity(file) {
  let sessionId = null, cwd = null;
  const input = fs.createReadStream(file, { encoding: "utf8" });
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (!item || typeof item !== "object") continue;
      if (!sessionId && typeof item.sessionId === "string" && item.sessionId.trim()) sessionId = item.sessionId.trim();
      if (!cwd && typeof item.cwd === "string" && item.cwd.trim()) cwd = item.cwd.trim();
      if (sessionId && cwd) break;
    }
  } finally { reader.close(); input.destroy(); }
  return { id: sessionId || path.basename(file, ".jsonl"), project: cwd };
}
// CodeBuddy / WorkBuddy transcripts carry agent-authored titles (`topic`) and
// user turns. Request latency is not recorded, so performance stays empty.
async function claudeForkMetadata(files) {
  const userKeys = new Set();
  const times = [];
  let title = null, titleRank = -Infinity;
  for (const file of files) {
    await forEachJsonLine(file, (item) => {
      const tsMs = epochMs(item.timestamp);
      if (item.type === "topic") {
        const text = string(item.topic) || string(item.title);
        if (text) {
          const rank = tsMs ?? -Infinity;
          if (title === null || rank >= titleRank) { title = text; titleRank = rank; }
        }
        return;
      }
      if (item.type === "message" && (item.role === "user" || item.message?.role === "user")) {
        const key = string(item.id) || string(item.uuid) || (tsMs ? `ts:${tsMs}` : null);
        if (key) userKeys.add(key);
        if (tsMs) times.push(tsMs);
        return;
      }
      if (tsMs && (item.type === "message" || item.type === "function_call" || item.providerData?.rawUsage)) times.push(tsMs);
    });
  }
  return { title, turns: userKeys.size, active_ms: activeMsFromTimes(times), activityObserved: times.length > 0 };
}
// pi-derived tools use the pi JSONL format: `session_info` is the agent's
// display name and main-transcript user messages are turns. Entry ids are
// deduplicated across copied files; nested subagent transcripts are not part
// of the collector's main-file token rows and are not counted here either.
async function piFamilyMetadata(files) {
  const userKeys = new Set();
  const times = [];
  let title = null, missingUserIdentity = false;
  for (const file of files) {
    await forEachJsonLine(file, (entry, lineNo) => {
      if (entry.type === "session") {
        const ts = piTimestampMs(entry, null);
        if (ts) times.push(ts);
        return;
      }
      if (entry.type === "session_info") {
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        title = name || null;
        return;
      }
      if (entry.type === "model_change") {
        const ts = piTimestampMs(entry, entry);
        if (ts) times.push(ts);
        return;
      }
      if (entry.type !== "message") return;
      const message = entry.message && typeof entry.message === "object" ? entry.message : null;
      if (!message) return;
      const ts = piTimestampMs(entry, message);
      if (ts) times.push(ts);
      if (message.role === "user") {
        const id = string(entry.id);
        if (!id) missingUserIdentity = true;
        userKeys.add(id || `${file}#${lineNo}`);
      }
    });
  }
  // Distinct idless lines in one transcript are observed turns. Across
  // copies/fragments we cannot tell a replay from a distinct identical turn
  // without identity; never infer a turn total from content or file order.
  const turns = missingUserIdentity && files.length > 1 ? null : userKeys.size;
  return { title, turns, active_ms: activeMsFromTimes(times), activityObserved: times.length > 0 };
}
async function metadata(source, file) {
  if (["deepai", "free-pi", "prime-agent"].includes(source)) {
    const obj = await firstJsonLine(file);
    return { id: obj.type === "session" ? string(obj.id) : null, project: string(obj.cwd), started: iso(obj.timestamp) };
  }
  if (source === "minimax-code") {
    const dir = path.basename(path.dirname(file));
    return { id: /session_([^/]+)$/.exec(dir)?.[1] || null };
  }
  if (source === "codebuddy") return codebuddyIdentity(file);
  if (source === "gemini") {
    const obj = file.endsWith(".jsonl") ? await firstJsonLine(file) : json(file);
    return { id: string(obj.sessionId), project: string(obj.cwd), started: iso(obj.startTime), ended: iso(obj.lastUpdated) };
  }
  if (source === "droid") {
    const obj = json(file);
    return { id: rollout.droidSessionIdFromPath(file), project: string(obj.cwd), snapshot: true, ended: new Date(fs.statSync(file).mtimeMs).toISOString() };
  }
  if (source === "reasonix") {
    const obj = optionalJson(file.replace(/\.telemetry\.json$/, ".meta"));
    json(file); // reject malformed snapshot instead of silently dropping it
    return { id: string(obj.id) || path.basename(file, ".jsonl.telemetry.json"), project: string(obj.cwd), snapshot: true, started: iso(obj.created_at), ended: iso(obj.updated_at) || new Date(fs.statSync(file).mtimeMs).toISOString() };
  }
  if (source === "roocode" || source === "kilo-code") {
    if (!Array.isArray(json(file))) throw new Error("invalid task metadata");
    return { id: path.basename(path.dirname(file)) };
  }
  if (source === "cline") {
    const obj = json(file);
    const id = string(obj.sessionId) || path.basename(file, ".messages.json");
    const meta = optionalJson(file.replace(/\.messages\.json$/, ".json"));
    // Cline allows teammate files with the same session UUID independently.
    // Scope the identity to the canonical local file, not a guessed account.
    return { id, identity: hash(fs.realpathSync(file)), project: string(meta.cwd) };
  }
  if (source === "craft") {
    const obj = await firstJsonLine(file);
    const date = (value) => Number.isFinite(Number(value)) && Number(value) > 0 ? new Date(Number(value)).toISOString() : null;
    return { id: string(obj.id) || string(obj.sdkSessionId), project: string(obj.cwd), snapshot: true, started: date(obj.createdAt), ended: date(obj.lastMessageAt) || date(obj.lastUsedAt) || new Date(fs.statSync(file).mtimeMs).toISOString() };
  }
  if (source === "muse") {
    const obj = await firstJsonLine(file);
    const id = obj.stream?.kind === "session" ? string(obj.stream.id) : null;
    return { id, project: null };
  }
  return {};
}
function toSummary(source, meta, rows, files, eventCount) {
  if (!rows.length || !rows.some((row) => row.total_tokens > 0)) return null;
  const tokens = empty();
  const models = new Map();
  const buckets = [];
  for (const row of rows) {
    add(tokens, row);
    const model = row.model || "unknown";
    const modelRow = models.get(model) || { model, ...empty() };
    add(modelRow, row);
    if (source === "prime-agent" && row.source && row.source !== source) {
      const parts = modelRow.backend_usage ||= [];
      let part = parts.find((part) => part.source === row.source);
      if (!part) { part = { source: row.source, backend: row.source.slice(source.length + 1), ...empty() }; parts.push(part); }
      add(part, row);
    }
    models.set(model, modelRow);
    if (!meta.snapshot) buckets.push({ model, timestamp: row.hour_start, ...(source === "prime-agent" && row.source !== source ? { source: row.source, backend: row.source.slice(source.length + 1) } : {}), ...Object.fromEntries(COUNTERS.map((key) => [key, row[key] || 0])) });
  }
  const times = rows.map((row) => row.hour_start).filter(Boolean).sort();
  const started = [meta.started, ...(meta.snapshot ? [] : times)].filter(Boolean).sort()[0] || meta.ended || null;
  const ended = [meta.ended, ...(meta.snapshot ? [] : times)].filter(Boolean).sort().at(-1) || started;
  const usage = [...models.values()];
  return {
    identity: meta.identity || meta.id, files, session_id: meta.id,
    project_ref: meta.project || null, model: usage.length === 1 ? usage[0].model : "mixed",
    started_at: started, ended_at: ended, tokens, total_tokens: tokens.total_tokens,
    ...(Object.prototype.hasOwnProperty.call(meta, "title") ? { title: meta.title || null } : {}),
    ...(Number.isFinite(meta.turns) || meta.turns === null ? { turns: meta.turns } : {}),
    ...(typeof meta.activityObserved === "boolean" ? { metadata_activity_observed: meta.activityObserved } : {}),
    model_usage: usage, ...(meta.snapshot ? {} : { usage_buckets: buckets }),
    active_ms: Number.isFinite(meta.active_ms) ? meta.active_ms : 0, usage_events: eventCount || 0, usage_precision: "reported",
    usage_time_precision: meta.snapshot ? "session_snapshot" : "half_hour",
    cost_source: "model_pricing",
    provenance: { source: "local-session-log", content_retained: false, usage: "collector-normalized", retry_confidence: "unavailable" },
  };
}
async function replay(source, files, env, scratch, priorSeen = []) {
  const queuePath = path.join(scratch, "session-counter.jsonl");
  await fsp.rm(queuePath, { force: true });
  const cursors = { hourly: { modelAttributionPolicy: { [source]: "observed" } } };
  const options = { cursors, queuePath, env };
  let result;
  const piKeys = { codebuddy: "codebuddy", deepai: "deepai", "free-pi": "freePi", "prime-agent": "primeAgent", "minimax-code": "minimaxCode" };
  if (piKeys[source]) cursors[piKeys[source]] = { seenIds: priorSeen };
  switch (source) {
    case "gemini": result = await rollout.parseGeminiIncremental({ ...options, source, sessionFiles: files }); break;
    case "droid": result = await rollout.parseDroidIncremental({ ...options, settingsFiles: files }); break;
    case "craft": result = await rollout.parseCraftIncremental({ ...options, sessionFiles: files }); break;
    case "reasonix": result = await rollout.parseReasonixIncremental({ ...options, telemetryFiles: files }); break;
    case "roocode":
    case "kilo-code": {
      const parser = source === "roocode" ? rollout.parseRoocodeIncremental : rollout.parseKilocodeIncremental;
      result = await parser({ ...options, taskFiles: files.map((filePath) => ({ filePath, taskUuid: path.basename(path.dirname(filePath)) })) });
      break;
    }
    case "cline": result = await rollout.parseClineIncremental({ ...options, sessionFiles: files.map((filePath) => ({ filePath, sessionId: path.basename(filePath, ".messages.json") })) }); break;
    case "codebuddy": result = await rollout.parseCodebuddyIncremental({ ...options, projectFiles: files }); break;
    case "deepai": result = await rollout.parseDeepaiCodeIncremental({ ...options, sessionFiles: files }); break;
    case "free-pi": result = await rollout.parseFreePiIncremental({ ...options, sessionFiles: files }); break;
    case "prime-agent": result = await rollout.parsePrimeAgentIncremental({ ...options, sessionFiles: files }); break;
    case "minimax-code": result = await rollout.parseMinimaxCodeIncremental({ ...options, sessionFiles: files }); break;
    case "muse":
      cursors.muse = { seenIds: priorSeen };
      result = await rollout.parseMuseIncremental({ ...options, sessionFiles: files });
      break;
    default: throw new Error("unsupported session parser");
  }
  // The fresh, source-local cursor holds precisely the collector's normalized
  // session counters, before queue grouping can assign any unknown model.
  const rows = Object.entries(cursors.hourly?.buckets || {}).map(([key, bucket]) => {
    const parsed = rollout.parseBucketKey(key);
    return { source: parsed.source, model: parsed.model, hour_start: parsed.hourStart, ...bucket.totals };
  }).filter((row) => (row.source === source || (source === "prime-agent" && row.source.startsWith(source + "-"))) && row.total_tokens > 0);
  return { rows, count: result?.eventsAggregated, seen: cursors[piKeys[source] || "muse"]?.seenIds || [] };
}
async function scanCommandCode(files) {
  const groups = new Map();
  const ownership = new Map();
  for (const file of files) {
    const { sessionId, cwd, records } = rollout.extractCommandCodeSessionUsage(await fsp.readFile(file, "utf8"));
    if (!sessionId) continue;
    const group = groups.get(sessionId) || { meta: { id: sessionId, project: cwd }, files: [] };
    group.files.push(file);
    groups.set(sessionId, group);
    // Mirror hourly collector's last-observed identity across forks and copies.
    for (const record of records) ownership.set(`${record.id}|${record.timestamp}`, { sessionId, record });
  }
  const bySession = new Map();
  for (const { sessionId, record } of ownership.values()) {
    const rows = bySession.get(sessionId) || [];
    rows.push({ ...record.totals, model: record.model, hour_start: record.timestamp });
    bySession.set(sessionId, rows);
  }
  return [...groups].map(([id, group]) => {
    const rows = bySession.get(id) || [];
    const row = toSummary("command-code", group.meta, rows, group.files, rows.length);
    if (row) row.usage_time_precision = "event";
    return row;
  }).filter(Boolean);
}
function workbuddyFiles(env, source) {
  const home = rollout.resolveWorkbuddyHome(env, source);
  const db = home ? path.join(home, "workbuddy.db") : null;
  return [...rollout.resolveWorkbuddyProjectFiles(env, source), ...(db && fs.existsSync(db) ? [db] : [])];
}
function number(value) { return Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0; }
function epoch(value) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) {
    const date = new Date(n > 1e10 ? n : n * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return iso(value);
}
async function scanGoose(files) {
  const groups = new Map();
  for (const file of files) {
    for (const row of rollout.readGooseSessionsFromSqlite(file, { readOnly: true, throwOnReadFailure: true })) {
      const id = string(row.id);
      const model = rollout.parseGooseModelName(row.model_config_json);
      const timestamp = rollout.parseGooseCreatedAt(row.created_at);
      if (!id || !model || !timestamp) continue;
      const input = number(row.accumulated_input_tokens ?? row.input_tokens);
      const output = number(row.accumulated_output_tokens ?? row.output_tokens);
      const reasoning = Math.max(0, number(row.accumulated_total_tokens ?? row.total_tokens) - input - output);
      const total = input + output + reasoning;
      const summary = toSummary("goose", { id, snapshot: true, started: timestamp, ended: timestamp }, [{
        model, hour_start: timestamp, input_tokens: input, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: total,
      }], [file], 0);
      if (summary && (!groups.has(id) || groups.get(id).total_tokens < total)) groups.set(id, summary);
    }
  }
  return [...groups.values()];
}
async function scanWorkbuddy(source, files) {
  const groups = new Map();
  const seen = new Set();
  const snapshots = new Map();
  const userKeys = new Map();
  const activityTimes = new Map();
  const titles = new Map();
  const addTime = (id, timestamp) => {
    const ms = timestamp ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(ms)) return;
    const set = activityTimes.get(id) || new Set();
    set.add(ms);
    activityTimes.set(id, set);
  };
  const collect = (id, cwd, file, updated, fallback, kind, row, started) => {
    group(id, cwd, file);
    const list = snapshots.get(id) || [];
    list.push({ updated, fallback, kind, row, started });
    snapshots.set(id, list);
  };
  const group = (id, cwd, file) => {
    const result = groups.get(id) || { meta: { id, project: cwd || null }, rows: [], files: [] };
    if (!result.meta.project && cwd) result.meta.project = cwd;
    if (!result.files.includes(file)) result.files.push(file);
    groups.set(id, result);
    return result;
  };
  for (const file of files.filter((file) => file.endsWith(".jsonl")).sort()) {
    // Topic rows can omit a sessionId. Resolve them only when all explicit
    // identifiers in this physical file agree; never assign a topic to an
    // arbitrary member of a multi-session file.
    const explicitIds = new Set();
    await forEachJsonLine(file, item => { const id = string(item.sessionId); if (id) explicitIds.add(id); });
    const topicFileId = explicitIds.size === 1 ? [...explicitIds][0]
      : explicitIds.size === 0 ? path.basename(file, ".jsonl") : null;
    const input = fs.createReadStream(file, { encoding: "utf8" });
    const reader = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of reader) {
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        if (!item || typeof item !== "object") continue;
        const id = string(item.sessionId) || path.basename(file, ".jsonl");
        const timestamp = epoch(item.timestamp);
        // Agent-authored topic title and user turns are metadata on the same
        // session id; they never touch the response-id usage dedupe set.
        if (item.type === "topic") {
          const text = string(item.topic) || string(item.title);
          const topicId = string(item.sessionId) || topicFileId;
          if (text && topicId) {
            const rank = timestamp ? Date.parse(timestamp) : -Infinity;
            const previous = titles.get(topicId);
            if (!previous || rank >= previous.rank) titles.set(topicId, { text, rank });
          }
          continue;
        }
        if (item.type === "message" && (item.role === "user" || item.message?.role === "user")) {
          const key = string(item.id) || string(item.uuid) || (timestamp ? `ts:${timestamp}` : null);
          if (key) {
            const set = userKeys.get(id) || new Set();
            set.add(key);
            userKeys.set(id, set);
          }
          if (timestamp) addTime(id, timestamp);
          // A user record normally carries no usage; keep counting it as
          // usage if a future/odd record does carry providerData.rawUsage.
          if (!item.providerData?.rawUsage) continue;
        }
        const p = item?.providerData;
        if (!p?.rawUsage) continue;
        const response = string(p.messageId) || string(item.uuid) || string(item.id) || (timestamp ? id + ":" + timestamp : null);
        if (!timestamp || !response || seen.has(response)) continue;
        seen.add(response);
        if (item.id) seen.add(item.id);
        const delta = rollout.workbuddyUsageDelta(p.rawUsage);
        if (!delta.total_tokens) continue;
        group(id, string(item.cwd), file).rows.push({ model: p.model || p.requestModelId || item.model || "unknown", hour_start: timestamp, ...delta });
        addTime(id, timestamp);
      }
    } finally { reader.close(); input.destroy(); }
  }
  for (const file of files.filter((file) => file.endsWith(".json") && !file.endsWith(".jsonl"))) {
    const trace = json(file).trace;
    if (!trace) continue;
    const id = string(trace.sessionId || trace.metadata?.sessionId || trace.traceId);
    const timestamp = epoch(trace.startedAt || trace.metadata?.startedAt);
    const info = trace.modelInfo || trace.metadata?.modelInfo || {};
    if (!id || !timestamp) continue;
    const input = number(info.totalInputTokens);
    const output = number(info.totalOutputTokens);
    const cached = Math.min(input, number(info.totalCachedTokens));
    if (!input && !output) continue;
    const updated = epoch(trace.updatedAt || trace.endedAt || trace.finishedAt || trace.metadata?.updatedAt || trace.metadata?.endedAt);
    collect(id, null, file, updated, new Date(fs.statSync(file).mtimeMs).toISOString(), "trace", { model: info.models?.[0] || info.model || "unknown", hour_start: updated || timestamp, input_tokens: input - cached, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output }, timestamp);
  }
  for (const file of files.filter((file) => file.endsWith(".db"))) {
    const opts = { label: "WorkBuddy sessions", readOnly: true, throwOnReadFailure: true };
    const query = (sql) => readSqliteJsonRowsAsync(file, sql, opts);
    const tables = new Set((await query("SELECT name FROM sqlite_master WHERE name IN ('session_usage','sessions')")).map((row) => row.name));
    if (!tables.has("session_usage")) continue;
    const columns = new Set((await query("PRAGMA table_info(session_usage)")).map((row) => row.name));
    if (!columns.has("session_id") || !columns.has("updated_at")) continue;
    const tokenKeys = ["input_tokens","inputTokens","prompt_tokens","promptTokens","cached_input_tokens","cachedInputTokens","cache_read_input_tokens","cacheReadInputTokens","cache_read_tokens","cacheReadTokens","cache_creation_input_tokens","cacheCreationInputTokens","prompt_cache_write_tokens","promptCacheWriteTokens","output_tokens","outputTokens","completion_tokens","completionTokens","reasoning_output_tokens","reasoningOutputTokens","reasoning_tokens","reasoningTokens"];
    const selected = ["session_id", "updated_at", ...tokenKeys.filter((key) => columns.has(key))];
    const rows = await query("SELECT " + selected.map((key) => '"' + key + '"').join(",") + " FROM session_usage");
    const meta = new Map();
    if (tables.has("sessions")) {
      const fields = new Set((await query("PRAGMA table_info(sessions)")).map((row) => row.name));
      if (fields.has("id")) {
        for (const row of await query("SELECT " + ["id","cwd","model"].filter((key) => fields.has(key)).join(",") + " FROM sessions")) meta.set(row.id, row);
      }
    }
    for (const row of rows) {
      const id = string(row.session_id);
      const timestamp = epoch(row.updated_at);
      if (!id || !timestamp) continue;
      const snapshot = rollout.workbuddySqliteUsageSnapshot(row);
      if (!snapshot) continue; // Context-window 'used' is not token consumption.
      collect(id, string(meta.get(id)?.cwd), file, timestamp, timestamp, "db", { model: meta.get(id)?.model || "unknown", hour_start: timestamp, input_tokens: snapshot.input, cached_input_tokens: snapshot.cacheRead, cache_creation_input_tokens: snapshot.cacheCreation, output_tokens: snapshot.output, reasoning_output_tokens: snapshot.reasoning, total_tokens: snapshot.input + snapshot.cacheRead + snapshot.cacheCreation + snapshot.output + snapshot.reasoning });
    }
  }
  for (const [id, entry] of titles) {
    const target = groups.get(id);
    if (target) target.meta.title = entry.text;
  }
  for (const [id, target] of groups) {
    // Detailed JSONL rows were fully read: zero user records is an observed
    // zero, and an absent topic is an explicit unknown title. Snapshot-only
    // rows never fabricate a turn count or a title.
    if (target.rows.length > 0) {
      if (!Object.prototype.hasOwnProperty.call(target.meta, "title")) target.meta.title = null;
      target.meta.turns = userKeys.get(id)?.size ?? 0;
      target.meta.active_ms = activeMsFromTimes([...(activityTimes.get(id) || [])]);
      target.meta.activityObserved = activityTimes.has(id);
    } else {
      target.meta.turns = userKeys.has(id) ? userKeys.get(id).size : null;
      target.meta.activityObserved = activityTimes.has(id);
      if (activityTimes.has(id)) target.meta.active_ms = activeMsFromTimes([...activityTimes.get(id)]);
    }
  }
  const same = (a,b) => COUNTERS.every(key => number(a[key]) === number(b[key]));
  for (const [id, candidates] of snapshots) {
    const target = groups.get(id);
    if (target.rows.length) {
      // Detailed round-trips take precedence. A larger snapshot cannot be
      // added because overlap is unknown; expose incomplete detail instead.
      const total = target.rows.reduce((n,r) => n + r.total_tokens, 0);
      if (candidates.some(c=>c.row.total_tokens > total)) target.meta.partial = true;
      continue;
    }
    const explicit = candidates.filter(c=>c.updated);
    const comparable = explicit.length === candidates.length || candidates.every(c=>c.kind === "trace");
    const ordered = [...candidates].sort((a,b)=>(b.updated||b.fallback).localeCompare(a.updated||a.fallback));
    const latest = ordered[0];
    const tied = ordered.filter(c=>(c.updated||c.fallback)===(latest.updated||latest.fallback));
    const ambiguous = (!comparable && candidates.some(c=>!same(c.row,latest.row))) || tied.some(c=>!same(c.row,latest.row));
    target.meta.snapshot = true;
    target.meta.started = latest.started || latest.updated || latest.fallback;
    target.meta.ended = latest.updated || latest.fallback;
    if (ambiguous) { target.meta.partial = true; continue; }
    // Equal counters are independently confirmed, but conflicting model
    // labels cannot be used to price them. Treat incomparable candidates
    // likewise; no traversal order can resolve ambiguous attribution.
    const attributionPeers = comparable ? tied : candidates;
    const modelConflict = new Set(attributionPeers.map(c => c.row.model)).size > 1;
    if (modelConflict) {
      target.meta.partial = true;
      target.meta.modelAmbiguous = true;
      target.rows.push({ ...latest.row, model: "unknown" });
    } else target.rows.push(latest.row);
  }
  return [...groups.values()].map(({ meta, files, rows }) => {
    const row = toSummary(source, meta, rows, files, meta.snapshot ? 0 : rows.length) ||
      (meta.partial ? { identity: meta.id, session_id: meta.id, files, project_ref: meta.project, model: "unknown", started_at: meta.started, ended_at: meta.ended, ...(meta.title ? { title: meta.title } : {}), ...(Number.isFinite(meta.turns) || meta.turns === null ? { turns: meta.turns } : {}), ...(typeof meta.activityObserved === "boolean" ? { metadata_activity_observed: meta.activityObserved } : {}), tokens: empty(), total_tokens: 0, model_usage: [], active_ms: Number.isFinite(meta.active_ms) ? meta.active_ms : 0, usage_events: 0, usage_precision: "unavailable", usage_time_precision: "session_snapshot", provenance: { source: "local-session-log", content_retained: false } } : null);
    if (row && meta.partial) { row.usage_is_incomplete = true; row.provenance.unavailable_events = 1; }
    if (row && meta.modelAmbiguous) { row.provenance.model_attribution = "ambiguous"; row.usage_precision = "reported_incomplete"; }
    if (row && !meta.snapshot) row.usage_time_precision = "event";
    return row;
  }).filter(Boolean);
}

async function scanHermes(files) {
  const groups = new Map();
  for (const file of files) {
    for (const row of rollout.readHermesSessions(file, 0, [], { readOnly: true, throwOnReadFailure: true })) {
      const id = string(row.id);
      const started = epoch(row.started_at);
      const ended = epoch(row.ended_at) || started;
      if (!id || !ended) continue;
      const input = number(row.input_tokens), output = number(row.output_tokens), cached = number(row.cache_read_tokens), created = number(row.cache_write_tokens), reasoning = number(row.reasoning_tokens);
      const total = input + output + cached + created + reasoning;
      const summary = toSummary("hermes", { id, snapshot: true, started, ended }, [{
        model: row.model || "hermes-agent", hour_start: ended, input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_creation_input_tokens: created, reasoning_output_tokens: reasoning, total_tokens: total,
      }], [file], 0);
      if (summary && (!groups.has(id) || groups.get(id).total_tokens < total)) groups.set(id, summary);
    }
  }
  return [...groups.values()];
}
async function scanDevin(files) {
  const allRows = [];
  for (const file of files) allRows.push(...await rollout.readDevinUsageRows(file, { readOnly: true, throwOnReadFailure: true }));
  const { events } = buildDevinUsageEvents(allRows);
  const groups = new Map();
  for (const event of events) {
    if (!event.sessionId) continue;
    const group = groups.get(event.sessionId) || { meta: { id: event.sessionId, project: event.workingDirectory }, rows: [] };
    group.rows.push({ ...event.totals, model: event.model, hour_start: new Date(event.tsMs).toISOString() });
    groups.set(event.sessionId, group);
  }
  return [...groups.values()].map(({ meta, rows }) => {
    const row = toSummary("devin", meta, rows, [], rows.length);
    if (row) row.usage_time_precision = "event";
    return row;
  }).filter(Boolean);
}
async function scanOpenclaw(files) {
  const groups = new Map();
  const get = (id, file) => {
    const group = groups.get(id) || { meta: { id }, files: [], rows: [], counts: new Map() };
    if (!group.files.includes(file)) group.files.push(file);
    groups.set(id, group);
    return group;
  };
  function consume(group, occurrence, obj) {
    if (obj?.type !== "message") return;
    const msg = obj.message;
    const usage = rollout.normalizeOpenclawUsage(msg?.usage);
    const timestamp = iso(obj.timestamp);
    if (!usage || !timestamp) return;
    const model = string(msg.model) || "unknown";
    const identity = rollout.openclawUsageEventIdentity(obj, msg, usage, model);
    const count = (occurrence.get(identity.key) || 0) + 1;
    occurrence.set(identity.key, count);
    const old = group.counts.get(identity.key) || 0;
    if (identity.unique ? old > 0 : count <= old) return;
    group.counts.set(identity.key, identity.unique ? 1 : count);
    const cached = number(usage.cacheRead);
    const input = Math.max(0, number(usage.input) - cached);
    const output = number(usage.output), created = number(usage.cacheWrite);
    group.rows.push({ model, hour_start: timestamp, input_tokens: input, output_tokens: output, cached_input_tokens: cached, cache_creation_input_tokens: created, reasoning_output_tokens: 0, total_tokens: input + output + cached + created });
  }
  // Legacy archives first so SQLite migration copies do not count twice.
  for (const file of files.filter((file) => !file.endsWith(".sqlite"))) {
    const id = path.basename(file).split(".jsonl")[0].split("-topic-")[0];
    if (!id) continue;
    const group = get(id, file), occurrence = new Map();
    const reader = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of reader) {
      if (!line.includes('"usage"')) continue;
      try { consume(group, occurrence, JSON.parse(line)); } catch { /* interrupted append */ }
    }
  }
  for (const file of files.filter((file) => file.endsWith(".sqlite"))) {
    // Exact upstream SQL projection: excludes compaction windows and never
    // exports chat bodies or tool args from SQLite.
    const rows = await readSqliteJsonRowsAsync(file, `
      SELECT e.session_id, json_object(
        'type', json_extract(e.event_json, '$.type'),
        'id', json_extract(e.event_json, '$.id'),
        'timestamp', json_extract(e.event_json, '$.timestamp'),
        'message', json_object(
          'role', json_extract(e.event_json, '$.message.role'),
          'model', json_extract(e.event_json, '$.message.model'),
          'provider', json_extract(e.event_json, '$.message.provider'),
          'api', json_extract(e.event_json, '$.message.api'),
          'timestamp', json_extract(e.event_json, '$.message.timestamp'),
          'responseId', json_extract(e.event_json, '$.message.responseId'),
          'usage', json_extract(e.event_json, '$.message.usage')
        )) AS event
      FROM transcript_events e JOIN session_windows w ON w.session_id = e.session_id
      WHERE json_valid(e.event_json) AND COALESCE(w.reason, '') != 'compaction'
        AND json_extract(e.event_json, '$.message.role') = 'assistant'
        AND json_extract(e.event_json, '$.message.usage') IS NOT NULL
      ORDER BY e.session_id, e.seq
    `, { readOnly: true, throwOnReadFailure: true, label: "OpenClaw sessions" });
    const occurrences = new Map();
    for (const row of rows) {
      if (!row.session_id) continue;
      const occurrence = occurrences.get(row.session_id) || new Map();
      occurrences.set(row.session_id, occurrence);
      consume(get(row.session_id, file), occurrence, JSON.parse(row.event));
    }
  }
  return [...groups.values()].map(({ meta, rows, files }) => {
    const row = toSummary("openclaw", meta, rows, files, rows.length);
    if (row) row.usage_time_precision = "event";
    return row;
  }).filter(Boolean);
}
async function scanZed(files) {
  const groups = new Map();
  for (const file of files) {
    const rows = rollout.readZedThreadRowsFromSqlite(file, null, { readOnly: true, throwOnReadFailure: true });
    for (const row of rows) {
      if (!row.id || !row.data_hex) continue;
      const doc = JSON.parse(await rollout.decodeZedThreadBlob({ dataType: row.data_type, data: Buffer.from(row.data_hex, "hex") }));
      const parsed = rollout.extractZedTotals(doc);
      if (!parsed) continue;
      const totals = parsed.totals;
      const total = totals.input + totals.output + totals.cache_read + totals.cache_write;
      const ended = iso(row.updated_at || row.created_at || doc.updated_at);
      if (!ended) continue;
      const summary = toSummary("zed", { id: row.id, started: iso(row.created_at), ended, snapshot: true }, [{
        model: parsed.model, hour_start: ended, input_tokens: totals.input, output_tokens: totals.output, cached_input_tokens: totals.cache_read, cache_creation_input_tokens: totals.cache_write, total_tokens: total,
      }], [file], 0);
      if (summary && (!groups.has(row.id) || summary.ended_at > groups.get(row.id).ended_at)) groups.set(row.id, summary);
    }
  }
  return [...groups.values()];
}
async function scanTrae(files, env, readRows = readTraeUsageRows) {
  const turns = new Map();
  for (const file of files) {
    for (const row of await readRows(file, { env })) {
      const id = string(row.session_id);
      const timestamp = traeTimestamp(row.created_at);
      const totals = normalizeTraeUsage(row.usage, { model: row.model });
      if (!id || !totals || !timestamp || (!row.turn_id && row.id == null)) continue;
      const key = row.turn_id ? JSON.stringify([id, row.turn_id]) : JSON.stringify([file, row.id]);
      const modified = traeTimestamp(row.updated_at) || timestamp;
      if (turns.has(key) && turns.get(key).modified >= modified) continue;
      turns.set(key, { id, modified, row: { ...totals, model: normalizeTraeModel(row.model), hour_start: timestamp } });
    }
  }
  const groups = new Map();
  for (const { id, row } of turns.values()) {
    const list = groups.get(id) || [];
    list.push(row);
    groups.set(id, list);
  }
  return [...groups].map(([id, rows]) => {
    const summary = toSummary("trae", { id }, rows, [], rows.length);
    if (summary) {
      summary.usage_precision = rows.some((row) => row.usage_precision === "estimated") ? "estimated" : "reported";
      summary.usage_time_precision = "event";
      if (rows.some((row) => row.unpriced_input_tokens > 0)) summary.usage_is_incomplete = true;
    }
    return summary;
  }).filter(Boolean);
}
async function scanCopilot(files) {
  const seen = new Map();
  const groups = new Map();
  for (const file of files) {
    const counts = new Map();
    for (const row of rollout.readCopilotSessionStoreUsageRows(file, 0, { readOnly: true, throwOnReadFailure: true })) {
      const id = string(row.session_id);
      const fingerprint = rollout.copilotStoreEventFingerprint(row);
      const timestamp = rollout.parseCopilotAppTimestamp(row.created_at);
      if (!id || !fingerprint || !timestamp) continue;
      const occurrence = (counts.get(fingerprint) || 0) + 1;
      counts.set(fingerprint, occurrence);
      if (occurrence <= (seen.get(fingerprint) || 0)) continue;
      seen.set(fingerprint, occurrence);
      const rows = groups.get(id) || [];
      rows.push({ ...rollout.normalizeCopilotSessionStoreUsage(row), model: rollout.normalizeCopilotAppModel(row.model) || "unknown", hour_start: timestamp });
      groups.set(id, rows);
    }
  }
  return [...groups].map(([id, rows]) => {
    const summary = toSummary("copilot", { id }, rows, [], rows.length);
    if (summary) summary.usage_time_precision = "event";
    return summary;
  }).filter(Boolean);
}
async function scanUnsloth(files) {
  const groups = new Map();
  const seen = new Set();
  for (const file of files) {
    const rows = rollout.readUnslothUsageRows(file, { readOnly: true, throwOnReadFailure: true });
    const sql = (query) => readSqliteJsonRowsAsync(file, query, { readOnly: true, throwOnReadFailure: true, label: "Unsloth sessions" });
    const columns = new Set((await sql("PRAGMA table_info(chat_messages)")).map((row) => row.name));
    if (!columns.has("thread_id")) continue;
    const ids = new Map((await sql("SELECT id, thread_id FROM chat_messages WHERE role = 'assistant'")).map((row) => [row.id, row.thread_id]));
    for (const row of rows) {
      if (row.usage_kind !== "chat") continue; // API usage has no chat thread identity.
      const id = ids.get(row.id);
      const parsed = rollout.normalizeUnslothUsageRow(row);
      if (!id || !parsed || seen.has(parsed.key)) continue;
      seen.add(parsed.key);
      const group = groups.get(id) || [];
      group.push({ ...parsed.totals, model: parsed.model, hour_start: epoch(row.created_at) || parsed.bucketStart });
      groups.set(id, group);
    }
  }
  return [...groups].map(([id, rows]) => {
    const summary = toSummary("unsloth", { id }, rows, [], rows.length);
    if (summary) summary.usage_time_precision = "event";
    return summary;
  }).filter(Boolean);
}
async function scanAdditionalSessions(source, files, env = process.env, context = {}) {
  const accepted = files.filter(file => primarySafe(file, env.HOME || env.USERPROFILE) &&
    rawDependencies(source, [file]).every(dep => dep === file || safeCompanion(file, dep)));
  const rejected = files.length - accepted.length;
  const rows = await scanSafeAdditionalSessions(source, accepted, env, context);
  if (rejected) {
    const result = [...rows];
    Object.defineProperty(result, "skippedFiles", { value: (rows.skippedFiles || 0) + rejected });
    return result;
  }
  return rows;
}
async function scanSafeAdditionalSessions(source, files, env, context) {
  if (source === "omo") return omoAdapter.scan(files, env, context);
  if (source === "kiro") return kiroAdapter.scan(files, env, context);
  if (source === "qoder" || source === "qoder-cn") return qoderAdapter.scan(files, env, { ...context, source });
  if (source === "copilot") return scanCopilot(files);
  if (source === "unsloth") return scanUnsloth(files);
  if (source === "zed") return scanZed(files);
  if (source === "trae") return scanTrae(files, env);
  if (source === "hermes") return scanHermes(files);
  if (source === "devin") return scanDevin(files);
  if (source === "openclaw") return scanOpenclaw(files);
  if (source === "goose") return scanGoose(files);
  if (source === "workbuddy" || source === "workbuddy-ai") return scanWorkbuddy(source, files);
  if (source === "command-code") return scanCommandCode(files);
  const groups = new Map();
  let skipped = 0;
  for (const file of canonicalFiles(files)) {
    try {
      const meta = await metadata(source, file);
      const identity = meta.identity || meta.id;
      if (!identity) { skipped++; continue; }
      const entries = groups.get(identity) || [];
      entries.push({ meta, file });
      groups.set(identity, entries);
    } catch { skipped++; }
  }
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-local-session-counters-"));
  const summaries = [];
  const seenMuse = new Set();
  try {
    for (const entries of groups.values()) {
      // Snapshot collectors contain cumulative rather than event-level usage:
      // never add two copies of the same logical session. Gemini mirrors may
      // also contain the same message ids; take the newest complete copy
      // rather than double-count them.
      const chooseOne = ["gemini", "droid", "reasonix", "craft"].includes(source);
      const selected = chooseOne ? [entries.sort((a, b) => fs.statSync(b.file).mtimeMs - fs.statSync(a.file).mtimeMs || fs.statSync(b.file).size - fs.statSync(a.file).size)[0]] : entries;
      try {
        const paths = selected.map((entry) => entry.file);
        const result = await replay(source, paths, env, scratch, [...seenMuse]);
        for (const id of result.seen) seenMuse.add(id);
        let meta = selected[0].meta;
        if (source === "codebuddy") {
          const extra = await claudeForkMetadata(paths);
          meta = { ...meta, title: extra.title, turns: extra.turns, active_ms: extra.active_ms, activityObserved: extra.activityObserved };
        } else if (["deepai", "free-pi", "prime-agent"].includes(source)) {
          const extra = await piFamilyMetadata(paths);
          meta = { ...meta, title: extra.title, turns: extra.turns, active_ms: extra.active_ms, activityObserved: extra.activityObserved };
        }
        const row = toSummary(source, meta, result.rows, paths, result.count);
        if (row) summaries.push(row);
      } catch { skipped++; }
    }
  } finally { await fsp.rm(scratch, { recursive: true, force: true }); }
  if (skipped) Object.defineProperty(summaries, "skippedFiles", { value: skipped });
  return summaries;
}
module.exports = { SOURCES, isMachineHome, discoverAdditionalSessions, dependencies, dependencyGuardKey, scanAdditionalSessions, scanTrae };
