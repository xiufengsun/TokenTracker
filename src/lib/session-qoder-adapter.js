"use strict";

// Qoder session metadata only. Keep edition boundaries and use the same
// token columns / activity rules as rollout's legacy and modern collectors.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const rollout = require("./rollout");
const wsl = require("./wsl-probe");
const COLUMNS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const zero = () => Object.fromEntries(COLUMNS.map(key => [key, 0]));
const add = (a, b) => { for (const k of COLUMNS) a[k] += b[k]; return a; };
const str = value => typeof value === "string" && value.trim() ? value.trim() : null;
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const canonical = f => fs.realpathSync(f);
function checkSource(source) {
  if (source !== "qoder" && source !== "qoder-cn") throw new Error("Unknown Qoder edition");
}
function dependencies(files) {
  return [...new Set(files.flatMap(f => /\.jsonl$/i.test(f) ? [f] : [f, f + "-wal"]))];
}
function statIfExists(f) {
  if (!f) return false;
  try { return fs.statSync(f).isFile(); }
  catch (e) { if (["ENOENT", "ENOTDIR"].includes(e.code)) return false; throw e; }
}
async function discover(home = os.homedir(), env = process.env, { machineHome = os.homedir(), source = "qoder", platform = process.platform, deps = {} } = {}) {
  checkSource(source);
  const real = path.resolve(home) === path.resolve(machineHome);
  // Never inherit production overrides/WSl probes in a temporary fixture home.
  const effective = real ? env : { APPDATA: path.join(home, "AppData", "Roaming"), TOKENTRACKER_WSL: "native-only", TOKENTRACKER_WSL_MODE: "native-only" };
  const cn = source === "qoder-cn";
  const options = { home, env: effective, platform, deps };
  const dbPaths = cn ? rollout.resolveQoderCnDbPaths(options) : rollout.resolveQoderDbPaths(options);
  const unreadable = [];
  const roots = [cn ? rollout.resolveQoderCnProjectsDir({ ...options, unreadable }) : rollout.resolveQoderProjectsDir({ ...options, unreadable })];
  const prefix = cn ? "QODER_CN" : "QODER";
  // In both mode include the native root in addition to the collector's
  // selected WSL root; normal explicit overrides continue to take precedence.
  if (real && platform === "win32" && wsl.getWslMode(effective) === "both" && !effective[prefix + "_PROJECTS_DIR"]) {
    roots.push(path.join(home, cn ? ".qoder-cn" : ".qoder", "projects"));
  }
  if (unreadable.length) throw new Error("Incomplete Qoder project discovery");
  const values = [];
  for (const f of Object.values(dbPaths)) if (statIfExists(f)) values.push(f);
  for (const dir of [...new Set(roots)]) values.push(...await rollout.listQoderNewSessionFiles(dir, { unreadable }));
  if (unreadable.length) throw new Error("Incomplete Qoder transcript discovery");
  const seen = new Set();
  return values.sort().filter(file => { const key = canonical(file); if (seen.has(key)) return false; seen.add(key); return true; });
}
function object(v) {
  if (v && typeof v === "object" && !Array.isArray(v)) return v;
  try { const o = JSON.parse(v); return o && typeof o === "object" && !Array.isArray(o) ? o : null; } catch { return null; }
}
function timestamp(v) {
  if (v === null || v === undefined || v === "") return 0;
  const numeric = (typeof v === "number" || /^\d+(?:\.\d+)?$/.test(v)) ? Number(v) : NaN;
  const ms = Number.isFinite(numeric) ? (numeric < 1e12 ? Math.floor(numeric * 1000) : Math.floor(numeric)) : Date.parse(v);
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : 0;
}
function recordTime(record) { return timestamp(record.timestamp) || timestamp(record.message?.timestamp); }
function modelId(v) {
  return str(v)?.replace(/^qoder-custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i, "") || null;
}
function legacyModel(row) {
  const direct = object(row.model_info), extra = object(row.record_extra), preferred = object(row.preferred_model_info);
  return modelId(direct?.model_key || direct?.modelKey) || modelId(extra?.modelConfig?.key || extra?.model_config?.key) || modelId(preferred?.model_key || preferred?.modelKey || preferred?.preferred_model || preferred?.preferredModel) || "qoder-agent";
}
function projectPath(value) {
  const raw = str(value);
  if (!raw || !raw.startsWith("file://")) return raw;
  try { return decodeURIComponent(new URL(raw).pathname); } catch { return null; }
}
function legacyTokens(info) {
  const row = object(info);
  if (!row) return null;
  const p = Number(row.prompt_tokens), c = Number(row.cached_tokens || 0), o = Number(row.completion_tokens);
  if (![p, c, o].every(n => Number.isFinite(n) && n >= 0)) return null;
  const prompt = Math.trunc(p), cached = Math.min(prompt, Math.trunc(c)), out = Math.trunc(o);
  return { ...zero(), input_tokens: prompt - cached, cached_input_tokens: cached, output_tokens: out, total_tokens: prompt + out };
}
function nominalCredits(usage) {
  return Math.max(0, ...[usage.credits, usage.original_credits].filter(v => typeof v === "number" && Number.isFinite(v))) >= 1e-6;
}
function newTokens(usage) {
  const count = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : 0;
  const inp = count(usage.input_tokens), cach = count(usage.cache_read_input_tokens ?? usage.cached_tokens), cc = count(usage.cache_creation_input_tokens), out = count(usage.output_tokens);
  if (!(inp || cach || cc || out)) return null;
  const inclusive = typeof usage.context_usage_ratio === "number" && Number.isFinite(usage.context_usage_ratio) && cach + cc <= inp;
  const ordinary = inclusive ? inp - cach - cc : inp;
  return { ...zero(), input_tokens: ordinary, cached_input_tokens: cach, cache_creation_input_tokens: cc, output_tokens: out, total_tokens: ordinary + cach + cc + out };
}
function sessionId(record) { return str(record.sessionId || record.session_id); }
function modelAt(configs, sid, t, fallback) {
  if (fallback.toLowerCase() !== "auto" || !sid) return fallback;
  const list = configs.get(sid) || [];
  let chosen = fallback;
  for (const cfg of list) { if (cfg.ts > t) break; chosen = cfg.model; }
  return chosen;
}
function groupKey(source, session, f, fallback = "") {
  return session ? JSON.stringify([source, "id", session]) : JSON.stringify([source, "unidentified", f, fallback]);
}
async function scan(files, env = process.env, { source = "qoder", readDb = rollout.readQoderDbMessages } = {}) {
  checkSource(source);
  const paths = [...new Set(files.map(canonical))].sort((a,b) => a.localeCompare(b));
  const modern = [];
  const dbs = [];
  const configs = new Map();
  const evidence = new Map();
  const groupMeta = new Map();
  function attach(group, file, sid, project) {
    const meta = groupMeta.get(group) || { files: new Set(), sid, project: null };
    meta.files.add(file);
    if (project && !meta.project) meta.project = project;
    groupMeta.set(group, meta);
  }
  // No prompt, response, content, credits or account data is emitted.
  for (const file of paths) {
    if (!/\.jsonl$/i.test(file)) { dbs.push(file); continue; }
    const fileMain = !/[\\/]subagents[\\/]/.test(file);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      let rec; try { rec = JSON.parse(lines[i]); } catch { continue; }
      if (!rec || typeof rec !== "object") continue;
      const sid = sessionId(rec), t = recordTime(rec);
      const group = groupKey(source, sid, file), project = str(rec.cwd);
      if (rec.type === "runtime-config") {
        const m = modelId(rec.model);
        if (sid && m && t) {
          const list = configs.get(sid) || [];
          list.push({ ts: t, model: m, i, file }); configs.set(sid, list);
          attach(group, file, sid, project);
        }
        continue;
      }
      if (rec.type !== "assistant" || rec.message?.role !== "assistant" || !object(rec.message.usage) || !t) continue;
      const usage = rec.message.usage, tokens = newTokens(usage);
      if (!tokens && usage.billable === false && !nominalCredits(usage)) continue;
      if (!tokens && !fileMain) continue; // collector only counts main-transcript activity
      const id = str(rec.message.id) || str(rec.uuid) || str(rec.id);
      modern.push({ group, sid, id, t, tokens, requested: modelId(rec.message.model) || "qoder-agent", file, i, main: fileMain, project });
      attach(group, file, sid, project);
    }
  }
  for (const vals of configs.values()) vals.sort((a,b) => a.ts-b.ts || a.i-b.i || a.file.localeCompare(b.file));
  // Explicit IDs only: never infer cross-storage equivalence from similarly
  // timed or similarly sized requests. Keep unknown IDs local to the file/row.
  for (const ev of modern) {
    const k = ev.sid && ev.id ? JSON.stringify([ev.group, ev.id]) : ev.id ? JSON.stringify([ev.group, ev.id]) : JSON.stringify([ev.group, ev.file, ev.i]);
    const old = evidence.get(k);
    if (old?.main && !ev.main) continue;
    evidence.set(k, { ...ev, model: modelAt(configs, ev.sid, ev.t, ev.requested), format: "jsonl" });
  }
  for (const file of dbs) {
    const rows = await readDb(file, { env, readOnly: true, throwOnReadFailure: true });
    for (const row of rows) {
      const sid = str(row.session_id), id = str(row.id), t = timestamp(row.gmt_create), tokens = legacyTokens(row.token_info);
      if (!tokens || !t) continue;
      const rowKey = id || (row.row_id === null || row.row_id === undefined ? null : String(row.row_id));
      if (!rowKey) continue;
      const group = groupKey(source, sid, file, rowKey), project = projectPath(row.project_uri);
      attach(group, file, sid, project);
      // Qoder session ID+message ID is the common stable identity; prefer the
      // modern transcript if it has real tokens, otherwise retain DB tokens
      // rather than dropping known usage due to a credit-only mirror.
      const key = sid && id ? JSON.stringify([group, id]) : JSON.stringify([group, file, rowKey]);
      const old = evidence.get(key);
      if (old?.tokens) continue;
      evidence.set(key, { group, sid, id, t, tokens, model: legacyModel(row), file, main: true, project, format: "legacy-db" });
    }
  }
  const grouped = new Map();
  for (const ev of evidence.values()) {
    const list = grouped.get(ev.group) || [];
    list.push(ev); grouped.set(ev.group, list);
  }
  return [...grouped.entries()].map(([group, events]) => {
    events.sort((a,b) => a.t-b.t || a.file.localeCompare(b.file));
    const meta = groupMeta.get(group), total = zero(), models = new Map(), buckets = [];
    let reported = 0, unavailable = 0;
    for (const ev of events) {
      if (!ev.tokens) { unavailable++; continue; }
      reported++;
      add(total, ev.tokens);
      const model = models.get(ev.model) || { model: ev.model, ...zero() };
      add(model, ev.tokens); models.set(ev.model, model);
      buckets.push({ model: ev.model, timestamp: new Date(ev.t).toISOString(), ...ev.tokens });
    }
    const modelUsage = [...models.values()];
    const observedModels = [...new Set(events.map(ev => ev.model))];
    return {
      source, identity: digest(group), files: [...meta.files].sort(), session_id: meta.sid || null, project_ref: meta.project || null,
      model: observedModels.length === 1 ? observedModels[0] : "mixed",
      started_at: new Date(events[0].t).toISOString(), ended_at: new Date(events.at(-1).t).toISOString(),
      tokens: total, total_tokens: total.total_tokens, model_usage: modelUsage, usage_buckets: buckets,
      active_ms: 0, usage_events: events.length, usage_precision: reported ? "reported" : "unavailable", usage_time_precision: "event",
      cost_source: "model_pricing",
      provenance: { source: "local-session-log", edition: source, usage: "collector-normalized", content_retained: false,
        reported_events: reported, unavailable_events: unavailable, retry_confidence: "unavailable", formats: [...new Set(events.map(ev => ev.format))] },
    };
  });
}
module.exports = { discover, scan, dependencies };
