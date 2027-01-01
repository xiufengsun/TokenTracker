"use strict";

// OmO's hourly collector in rollout.js treats reasoning as a subset of
// output, deduplicates entries by id, and reconciles Claude response mirrors.
// The Sessions sidecar collects only counters and session metadata. All
// response/entry identities and raw records are ephemeral to a scan.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { physicalJsonlRecords } = require("./jsonl-lines");
const { resolveOmoAgentDir, omoAgentDirCollidesWithOmp } = require("./rollout");

const FIELDS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const empty = () => Object.fromEntries(FIELDS.map(k => [k, 0]));
const int = v => Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0;
const str = v => typeof v === "string" && v.trim() ? v.trim() : null;
const valid = t => Number.isFinite(t) && t >= Date.UTC(2020,0,1) && Number.isFinite(new Date(t).getTime());
const iso = t => valid(t) ? new Date(t).toISOString() : null;
const add = (a,b) => { for(const k of FIELDS) a[k] += b[k]; };
const hash = s => crypto.createHash("sha256").update(s).digest("hex").slice(0,24);
const within = (root,file) => {
  const r = path.relative(root,file);
  return r !== ".." && !r.startsWith(".."+path.sep) && !path.isAbsolute(r);
};

function eventTimestamp(entry,msg) {
  const direct = Number(msg?.timestamp);
  if (valid(direct)) return direct;
  const t = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return valid(t) ? t : null;
}
function normalizedUsage(u) {
  if(!u || typeof u !== "object" || Array.isArray(u)) return null;
  // Upstream pickUsageInt first present numeric in ["reasoningTokens","reasoning"].
  const input = int(u.input), cached = int(u.cacheRead), created = int(u.cacheWrite), output = int(u.output);
  const reasoning = u.reasoningTokens != null && Number.isFinite(Number(u.reasoningTokens)) ? int(u.reasoningTokens) : int(u.reasoning);
  if(!input && !cached && !created && !output && !reasoning) return null;
  const reported = int(u.totalTokens);
  // Never add reasoning again: OmO's total/output already includes it.
  return { input_tokens: input, cached_input_tokens: cached, cache_creation_input_tokens: created,
    output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: reported || input+cached+created+output };
}
function incomplete(file,error) {
  const err = new Error("OmO session inventory incomplete: " + file);
  err.code = "OMO_INVENTORY_INCOMPLETE";
  err.cause = error;
  return err;
}

function discover(home = os.homedir(), env = process.env, { machineHome = os.homedir() } = {}) {
  const native = path.resolve(home) === path.resolve(machineHome);
  const localEnv = native ? {...env, HOME: env.HOME || home} : {
    HOME: home, USERPROFILE: home, TOKENTRACKER_WSL: "native-only", TOKENTRACKER_WSL_MODE: "native-only",
    TOKENTRACKER_OMO_AGENT_DIR: path.join(home, ".omo", "agent"),
  };
  if (omoAgentDirCollidesWithOmp(localEnv)) return []; // do not claim a shared OMP root
  const agent = resolveOmoAgentDir(localEnv);
  if (!agent) return [];
  const root = path.join(agent, "sessions");
  let realRoot;
  try { realRoot = fs.realpathSync(root); }
  catch (e) { if(e.code === "ENOENT") return []; throw incomplete(root,e); }
  if(!native && !within(fs.realpathSync(home),realRoot)) return []; // fixture isolation, including junctions
  const files = [], visited = new Set();
  function walk(dir,depth) {
    let real, entries;
    try {
      real = fs.realpathSync(dir);
      if(!within(realRoot,real) || visited.has(real)) return;
      visited.add(real);
      entries = fs.readdirSync(dir,{withFileTypes:true});
    } catch(e) { if(e.code === "ENOENT") return; throw incomplete(dir,e); }
    for(const entry of entries) {
      const file = path.join(dir,entry.name);
      // No links: a symlink/junction may leave the intended session root.
      if(entry.isSymbolicLink()) continue;
      if(entry.isDirectory()) walk(file,depth+1);
      else if(depth >= 1 && entry.isFile() && entry.name.endsWith(".jsonl")) files.push(file);
    }
  }
  walk(root,0);
  return files.sort((a,b) => a.localeCompare(b));
}
const dependencies = files => files; // discover returns nested files explicitly

function canonicalFiles(files) {
  const seen = new Set(), out = [];
  for (const file of [...new Set((files || []).filter(file=>typeof file==="string"))].sort((a,b) => a.localeCompare(b))) {
    if(typeof file !== "string" || !file.endsWith(".jsonl")) continue;
    let real;
    try { real = fs.realpathSync(file); }
    catch(e) { throw incomplete(file,e); }
    if(!seen.has(real)) { seen.add(real); out.push(file); }
  }
  return out;
}
function mainFor(file,all) {
  // OmO stores descendants beneath the main transcript's file stem, at
  // arbitrary depth; only the top-level existing owner names that session.
  let dir = path.dirname(file), main = null;
  while(dir !== path.dirname(dir)) {
    const candidate = dir + ".jsonl";
    if(all.has(candidate)) main = candidate;
    dir = path.dirname(dir);
  }
  return main || file;
}
function sessionIdFromFile(file) {
  const stem = path.basename(file,".jsonl");
  const i = stem.lastIndexOf("_");
  return i > 0 && i < stem.length-1 ? stem.slice(i+1) : stem;
}
async function readFile(file) {
  const events = [], times = [];
  let sid = null, project = null, started = null, observed = false, missing = 0;
  const input = fs.createReadStream(file);
  try {
    for await(const record of physicalJsonlRecords(input,{invalidUtf8:"record",maxRecordBytes:64*1024*1024})) {
      if(record.oversized || record.utf8Valid === false || !record.line) { if(!record.terminated) break; continue; }
      let entry;
      try { entry = JSON.parse(record.line); } catch { if(!record.terminated) break; continue; }
      if(!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if(entry.type === "session") {
        sid ||= str(entry.id);
        project ||= str(entry.cwd);
        const t = eventTimestamp(entry,null);
        if(t != null && started == null) started = t;
        if(t != null) times.push(t);
        observed = true;
        continue;
      }
      if(entry.type !== "message") continue;
      const msg = entry.message;
      if(!msg || typeof msg !== "object") continue;
      observed = true;
      const t = eventTimestamp(entry,msg);
      if(t != null) times.push(t);
      if(msg.role !== "assistant") continue;
      const usage = normalizedUsage(msg.usage);
      if(!usage) continue;
      const id = str(entry.id);
      if(!id || t == null || !usage.total_tokens) { missing++; continue; }
      events.push({id, responseId:str(msg.responseId), timestamp:t, model:str(msg.model)||"omo-unknown", usage});
    }
  } catch(e) { throw incomplete(file,e); }
  finally { input.destroy(); }
  return {sid,project,started,events,times,observed,missing};
}
function explicitOwner(event,context) {
  if(!event.responseId) return "omo"; // hourly contract has no cross-source identity without responseId
  const id = event.responseId;
  const claude = context.claudeResponseIds instanceof Set && context.claudeResponseIds.has(id);
  const omo = context.omoResponseIds instanceof Set && context.omoResponseIds.has(id);
  if(claude && omo) return "ambiguous";
  if(claude) return "claude";
  if(omo || context.claudeOwnershipComplete === true) return "omo";
  return "ambiguous";
}
function eventSignature(row) {
  return JSON.stringify([row.responseId,row.timestamp,row.model,...FIELDS.map(k=>row.usage[k])]);
}
function responseSignature(row) {
  return JSON.stringify([row.model,...FIELDS.map(k=>row.usage[k])]);
}

async function scan(files,env = process.env,context = {}) {
  const canonical = canonicalFiles(files);
  const all = new Set(canonical), groups = new Map();
  // Read in stable order, then assign fork prefixes by original session start,
  // not filenames which may sort in the opposite chronological order.
  for(const file of canonical) {
    const main = mainFor(file,all);
    const group = groups.get(main)||{main,files:[],data:[],events:[],times:[],missing:0,ambiguous:0,mirror:0,duplicates:0,observed:false};
    const d = await readFile(file);
    group.files.push(file); group.data.push({file,...d});
    for(const event of d.events) group.events.push(event); for(const ts of d.times) group.times.push(ts); group.missing+=d.missing; group.observed ||= d.observed;
    groups.set(main, group);
  }
  const ordered = [...groups.values()].map(g=>{
    const main = g.data.find(d=>d.file===g.main);
    return {...g,sid:main.sid||sessionIdFromFile(g.main),project:main.project,start:main.started ?? g.times.reduce((min,t)=>Math.min(min,t),Infinity)};
  }).sort((a,b)=>(a.start-b.start)||a.main.localeCompare(b.main));
  // Identical session IDs from copied files form one session. Merge metadata
  // but not token values until globally resolving duplicate identities.
  const sessions = new Map();
  for(const g of ordered) {
    const key = g.sid || hash(g.main);
    const existing = sessions.get(key);
    if(!existing) sessions.set(key,g);
    else {
      for(const file of g.files) existing.files.push(file);for(const event of g.events) existing.events.push(event);for(const time of g.times) existing.times.push(time);
      existing.missing+=g.missing;existing.observed ||= g.observed;existing.project ||= g.project;
    }
  }
  const candidates = new Map();
  for(const g of sessions.values()) {
    g.accepted = [];
    for(const event of g.events) {

      const previous = candidates.get(event.id);
      const current = {event,group:g};
      if(!previous) candidates.set(event.id,{first:current,signature:eventSignature(event),conflict:false});
      else if(previous.signature === eventSignature(event)) g.duplicates++;
      else {
        if(!previous.conflict) {previous.first.group.ambiguous++;previous.conflict=true;}
        g.ambiguous++;
      }
    }
  }
  // Distinct local entries can still represent one routed response ID. Treat
  // differing metadata/counters conservatively rather than count both.
  const responseOwners = new Map(), noResponse = [];
  for(const candidate of candidates.values()) {
    if(candidate.conflict) continue;
    const v=candidate.first, id=v.event.responseId;
    const owner=explicitOwner(v.event,context);
    if(owner==="claude") {v.group.mirror++;continue;}
    if(owner!=="omo") {v.group.ambiguous++;continue;}
    if(!id) {noResponse.push(v);continue;}
    const sig=responseSignature(v.event), prior=responseOwners.get(id);
    if(!prior) responseOwners.set(id,{first:v,signature:sig,conflict:false});
    else if(prior.signature===sig) v.group.duplicates++;
    else {
      if(!prior.conflict) {prior.first.group.ambiguous++;prior.conflict=true;}
      v.group.ambiguous++;
    }
  }
  for(const v of [...noResponse,...[...responseOwners.values()].filter(x=>!x.conflict).map(x=>x.first)]) v.group.accepted.push(v.event);
  const rows = [];
  for(const g of sessions.values()) {
    if(!g.observed) continue;
    const tokens = empty(), models = new Map(), buckets = new Map();
    for(const e of g.accepted) {
      add(tokens,e.usage);
      const model = models.get(e.model)||{model:e.model,...empty(),usage_events:0};add(model,e.usage);model.usage_events++;models.set(e.model,model);
      const timestamp = iso(e.timestamp), key = e.model+"\0"+timestamp;
      const bucket = buckets.get(key)||{model:e.model,timestamp,...empty(),usage_events:0};add(bucket,e.usage);bucket.usage_events++;buckets.set(key,bucket);
    }
    const list = [...models.values()], sortedTimes = [...new Set(g.times)].sort((a,b)=>a-b);
    const uncertain = g.ambiguous>0||g.missing>0;
    rows.push({
      identity:g.sid||hash(g.main), files:[...new Set(g.files)], session_id:g.sid||null, project_ref:g.project||null,
      model:list.length===1?list[0].model:list.length>1?"mixed":"omo-unknown",
      started_at:iso(sortedTimes[0]),ended_at:iso(sortedTimes.at(-1)),tokens,total_tokens:tokens.total_tokens,
      model_usage:list,usage_buckets:[...buckets.values()].sort((a,b)=>a.timestamp.localeCompare(b.timestamp)||a.model.localeCompare(b.model)),
      active_ms:0,usage_events:g.accepted.length,usage_precision:uncertain?"unavailable":"reported",
      usage_time_precision:"event",cost_source:"model_pricing",
      provenance:{source:"local-session-log",confidence:uncertain?"partial":"observed",content_retained:false,usage:"omo-jsonl-metadata",
        ownership_complete:!uncertain,excluded_claude_mirrors:g.mirror,excluded_ambiguous:g.ambiguous,
        excluded_invalid_usage:g.missing,excluded_duplicates:g.duplicates}
    });
  }
  return rows;
}

module.exports = {discover,dependencies,scan,normalizedUsage};
