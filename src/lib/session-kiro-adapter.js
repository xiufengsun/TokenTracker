"use strict";

// Kiro's aggregate IDE token counters have no conversation identity. Only
// CLI conversation storage is eligible for Sessions. Never expose message
// text, tool input, credentials or credit billing as token/cost data.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");
const rollout = require("./rollout");
const wsl = require("./wsl-probe");
const { readSqliteJsonRowsAsync } = require("./sqlite-reader");
const FIELDS = ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_output_tokens"];
const str = x => typeof x === "string" && x.trim() ? x.trim() : null;
const number = x => typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0;
const ts = x => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() ? Date.parse(x) : NaN; return Number.isFinite(n) && n > 0 && n <= 8640000000000000 ? new Date(n).toISOString() : null; };
const earliest = (a,b) => !a ? b : !b ? a : a < b ? a : b;
const latest = (a,b) => !a ? b : !b ? a : a > b ? a : b;
const counters = (i=0,c=0,w=0,o=0,r=0) => ({input_tokens:i,cached_input_tokens:c,cache_creation_input_tokens:w,output_tokens:o,reasoning_output_tokens:r,total_tokens:i+c+w+o+r});
function add(dst, src) { for (const k of [...FIELDS,"total_tokens"]) dst[k] += src[k]; }
function modelName(raw) {
  let n = str(raw); if (!n) return "kiro-cli-agent";
  n = n.toLowerCase().replace(/^(?:qdev|kiro)::/, "").replace(/^(?:arn:aws:bedrock:[^:]*:[^:]*:(?:foundation-model\/)?|anthropic\.|openai\.|aws\.)/, "");
  n = n.replace(/_\d{8}_v\d+_\d+$/, "").replace(/_v\d+$/, "").replace(/_/g,"-").replace(/:\d+$/," ").trim().replace(/-\d{8}-v\d+$|-v\d+$|-\d{8}$|\.v\d+$/," ").trim();
  return n === "auto" || !n ? "kiro-cli-agent" : n;
}
function canon(files) { const seen = new Set(); return files.filter(f=>typeof f === "string").sort().filter(f=>{try { if (!fs.statSync(f).isFile()) return false; const real = fs.realpathSync(f); if (seen.has(real)) return false; seen.add(real); return true; } catch {return false;} }); }
function discover(home, env = process.env, {machineHome = os.homedir()}={}) {
  const real = path.resolve(home) === path.resolve(machineHome);
  const local = real ? {...env, HOME:home} : {HOME:home,USERPROFILE:home,LOCALAPPDATA:path.join(home,"AppData","Local"),TOKENTRACKER_WSL_MODE:"native-only"};
  const files = [];
  function collect(e){ const db = rollout.resolveKiroCliDbPath(e); if (db && /\.sqlite3$|\.sqlite$|\.db$/i.test(db)) files.push(db); files.push(...rollout.resolveKiroCliSessionFiles(e)); }
  if (!real || process.platform !== "win32" || wsl.shouldProbeNative(local)) collect(local);
  if (real && process.platform === "win32" && !local.KIRO_HOME && !local.KIRO_CLI_DB_PATH && wsl.shouldProbeWsl(local)) {
    // Match the upstream WSL discovery path; never probe WSL in fixture mode.
    const h = wsl.discoverWslHome(".kiro",{env:local}); const d = wsl.discoverWslHome(".local/share/kiro-cli",{env:local});
    const root = h ? path.dirname(h) : d ? path.resolve(d,"..","..","..") : null;
    if(root) collect({...local,HOME:root,KIRO_HOME:path.join(root,".kiro"),KIRO_CLI_DB_PATH:path.join(root,".local","share","kiro-cli","data.sqlite3")});
  }
  return canon(files).filter(f=>{ if(real)return true; const rel=path.relative(fs.realpathSync(home),fs.realpathSync(f)); return rel!==".."&&!rel.startsWith(".."+path.sep)&&!path.isAbsolute(rel); });
}
function dependencies(files) { return [...new Set(files.flatMap(f=>f.endsWith("messages.jsonl")?[f,path.join(path.dirname(f),"session.json")]:f.endsWith(".json")?[f,f.replace(/\.json$/,".jsonl")]:[f,f+"-wal",f+"-shm"]))]; }
function readJson(file){ try{return JSON.parse(fs.readFileSync(file,"utf8"));}catch(e){if(e.code==="ENOENT")return {};throw e;} }
async function lines(file, fn){ let input,partial=false; try{input=fs.createReadStream(file,{encoding:"utf8"}); const reader=readline.createInterface({input,crlfDelay:Infinity}); for await(const line of reader){if(!line.trim())continue;try{fn(JSON.parse(line));}catch(e){if(!(e instanceof SyntaxError))throw e;partial=true;}}}catch(e){if(e.code!=="ENOENT")throw e;}finally{if(input) input.destroy();} return partial; }
function explicit(x) {
  if(!x||typeof x!=="object")return null;
  const u=x.usage&&typeof x.usage==="object"?x.usage:x;
  const v=[u.input_token_count??u.input_tokens??u.inputTokens, u.cache_read_input_tokens??u.cached_input_tokens??u.cacheReadInputTokens, u.cache_creation_input_tokens??u.cache_write_input_tokens??u.cacheCreationInputTokens, u.output_token_count??u.output_tokens??u.outputTokens, u.reasoning_output_tokens??u.reasoningTokens];
  // Zero counters are known zero placeholders in legacy Kiro, not evidence.
  if(!v.some(n=>typeof n==="number"&&Number.isFinite(n)&&n>0))return null;
  return counters(...v.map(number));
}
const estimate = (i,o,r=0) => counters(Math.floor(number(i)/4),0,0,Math.floor(number(o)/4),Math.floor(number(r)/4));
const eventIds = a => [...new Set(a.map(str).filter(Boolean))];
function event({id,mids=[],when,end,model,tokens,precision,kind,file}){return {id:str(id),mids:eventIds(mids),when,end:end||when,model:modelName(model),tokens:tokens||counters(),precision:precision||"unavailable",kind,file};}
function contentChars(x){if(typeof x==="string")return x.length;if(Array.isArray(x))return x.reduce((n,v)=>n+contentChars(v),0);if(!x||typeof x!=="object")return 0;for(const k of ["content","text","value","parts","entries"])if(x[k]!==undefined)return contentChars(x[k]);return 0;}
async function legacy(file){
  const s=readJson(file), st=s.session_state||{}, turns=st.conversation_metadata?.user_turn_metadatas; if(!Array.isArray(turns))return null;
  const id=str(s.session_id)||path.basename(file,".json"), project=str(s.cwd)||str(st.cwd)||str(st.conversation_metadata?.cwd), fallback=st.rts_model_state?.model_info?.model_id||st.rts_model_state?.model_info?.model_name;
  const owner=new Map(), prompt=new Map(), output=new Map(), claimed=new Set(), known=new Set();let pending=0;
  turns.forEach((t,i)=>{for(const mid of (Array.isArray(t?.message_ids)?t.message_ids:[])) if(str(mid))owner.set(mid,i);});
  const sibling=file.replace(/\.json$/,".jsonl"); const partial=await lines(sibling,e=>{const d=e?.data, mid=str(d?.message_id);if(!mid||known.has(mid))return;known.add(mid);let n=0;for(const c of Array.isArray(d.content)?d.content:[]){if(c?.kind==="text"&&typeof c.data==="string")n+=c.data.length;else if(c?.kind==="toolUse"&&c.data&&typeof c.data==="object")n+=JSON.stringify(c.data.input||{}).length;}
    if(e.kind==="Prompt")pending+=n;else if(e.kind==="AssistantMessage"&&owner.has(mid)){const i=owner.get(mid);if(!claimed.has(i)){claimed.add(i);prompt.set(i,pending);pending=0;}output.set(i,(output.get(i)||0)+n);} });
  const events=[];for(const [i,t] of turns.entries()){if(!t||typeof t!=="object")continue;const mids=Array.isArray(t.message_ids)?t.message_ids:[];const r=t.loop_id?.rand??t.loop_id?.seed;const rid=str(t.request_id)||(r!=null?`${id}:${r}`:str(t.message_id)||str(mids[0]));const when=ts(t.request_start_timestamp_ms)||ts(t.start_timestamp)||ts(t.end_timestamp)||ts(t.timestamp)||ts(t.created_at);if(!rid||!when)continue;
    const real=explicit(t), approx=estimate(prompt.get(i),output.get(i));events.push(event({id:rid,mids:[...mids,t.message_id],when,end:ts(t.end_timestamp),model:t.model_id||t.modelId||fallback,tokens:real||approx,precision:real?"reported":(approx.total_tokens?"estimated":"unavailable"),kind:"legacy",file})); }
  return {id, aliases:[id],project,partial,started:ts(s.created_at),ended:ts(s.updated_at),events,files:[file,...(fs.existsSync(sibling)?[sibling]:[])]};
}
async function v2(file){
  const metaPath=path.join(path.dirname(file),"session.json"); let s={},partialMeta=false;try{s=readJson(metaPath);}catch(e){if(!(e instanceof SyntaxError))throw e;partialMeta=true;}
  const dir=path.basename(path.dirname(file));const id=str(s.id)||dir;const aliases=[id,dir];if(dir.startsWith("sess_"))aliases.push(dir.slice(5)); const fallback=s.modelId; const project=str(s.cwd)||str(s.workspacePath)||str(s.projectPath);const events=[];const seen=new Set(), byExecution=new Map(), reported=new Map();let pending=0,pendingAt=null,turn=null,index=0,started=ts(s.createdAt),ended=ts(s.lastModifiedAt);
  function flush(){if(!turn)return; const when=turn.when||pendingAt||started;if(when&&(turn.o||turn.r||turn.reported)){const rid=turn.id||`${id}:v2:${index}`; const tokens=turn.reported||estimate(turn.i,turn.o,turn.r);const ev=event({id:rid,mids:[...turn.mids],when,end:turn.end,model:turn.model||fallback,tokens,precision:turn.reported?"reported":tokens.total_tokens?"estimated":"unavailable",kind:"v2",file}); events.push(ev);if(turn.id)byExecution.set(turn.id,ev);}index++;turn=null;}
  function start(p,when){flush();turn={id:str(p.executionId),when:when||pendingAt,i:pending,o:0,r:0,mids:new Set(),reported:null,model:null,end:when};pending=0;pendingAt=null;}
  const partial=await lines(file,e=>{const p=e?.payload;if(!p||typeof p!=="object")return;const type=str(p.type)?.toLowerCase(), when=ts(e.timestamp), eid=str(e.id);if(eid&&seen.has(eid))return;if(eid)seen.add(eid);if(when){started=earliest(started,when);ended=latest(ended,when);}
    if(type==="usage_summary"){const real=explicit(p);const execution=str(p.executionId); if(real&&execution)reported.set(execution,real);return;} // credit-only summaries never become token counts
    if(type==="user"){flush();pending=contentChars(p.content);pendingAt=when;return;}if(type==="turn_start"){start(p,when);return;}
    if(["assistant","tool_call","tool_result"].includes(type)&&!turn)start(p,when);if(!turn)return;if(!turn.id)turn.id=str(p.executionId);if(eid)turn.mids.add(eid);turn.end=latest(turn.end,when);const real=explicit(p);if(real&&type==="turn_end")turn.reported=real;
    if(type==="assistant"){const n=contentChars(p.content);if(str(p.operationType)?.toLowerCase()==="reasoning")turn.r+=n;else turn.o+=n;turn.model=str(p.reasoningModelId)||turn.model;}else if(type==="tool_result")turn.i+=contentChars(p.content);else if(type==="turn_end")flush(); });flush();
  for(const [rid,tokens] of reported){const ev=byExecution.get(rid);if(ev){ev.tokens=tokens;ev.precision="reported";}}
  return {id,aliases,project,partial:partial||partialMeta,started,ended,events,files:[file,...(fs.existsSync(metaPath)?[metaPath]:[])]};
}
async function database(file,env,context){
  const sql="SELECT conversation_id,json_extract(value,'$.model_info.model_id') AS session_model_id,json_extract(value,'$.user_turn_metadata.continuation_id') AS continuation_id,json_extract(value,'$.user_turn_metadata.requests') AS requests_json FROM conversations_v2 WHERE json_valid(value) AND json_extract(value,'$.user_turn_metadata.requests') IS NOT NULL";
  let snap=null;try{if(wsl.isUncPath(file)){snap=wsl.snapshotSqliteDb(file); if(snap.walCopyFailed)throw new Error("KIRO_WAL_SNAPSHOT_FAILED");} const rows=await readSqliteJsonRowsAsync(snap?.path||file,sql,{...context.sqliteOptions,env,readOnly:true,throwOnReadFailure:true,label:"Kiro CLI Sessions",maxBuffer:128*1024*1024,timeout:120000}); const out=[];
    for(const row of rows){const conv=str(row.conversation_id), cont=str(row.continuation_id);if(!conv&&!cont)continue;let requests;try{requests=JSON.parse(row.requests_json);}catch{continue;}if(!Array.isArray(requests))continue;const events=[];for(const r of requests){if(!r||typeof r!=="object")continue;const when=ts(r.request_start_timestamp_ms), id=str(r.request_id)||str(r.message_id);if(!when||!id)continue;const real=explicit(r),approx=estimate(r.user_prompt_length,r.response_size,r.reasoning_size);events.push(event({id,mids:[r.message_id],when,end:ts(r.request_end_timestamp_ms),model:r.model_id||row.session_model_id,tokens:real||approx,precision:real?"reported":approx.total_tokens?"estimated":"unavailable",kind:"sqlite",file}));}out.push({id:cont||conv,aliases:[conv,cont].filter(Boolean),project:null,events,files:[file],database:true});}return out;
  }finally{snap?.cleanup();}
}
function merge(records){
  // Exact session/continuation identities bridge migrations; physical copies
  // never inflate the same request or message. No guess based on timestamps.
  const groups=[]; const aliases=new Map();
  for(const r of records){if(!r||!str(r.id))continue; const keys=eventIds([r.id,...r.aliases]), matched=[...new Set(keys.map(k=>aliases.get(k)).filter(Boolean))];let g=matched[0];if(!g){g={id:r.id,records:[],aliases:new Set()};groups.push(g);}for(const other of matched.slice(1)){g.records.push(...other.records);for(const k of other.aliases){g.aliases.add(k);aliases.set(k,g);}groups.splice(groups.indexOf(other),1);}g.records.push(r);for(const k of keys){g.aliases.add(k);aliases.set(k,g);} }
  return groups.map(g=>{const primary=g.records.find(r=>r.database)||g.records[0];const id=primary.id, all=g.records.flatMap(r=>r.events);const grouped=[];const keyMap=new Map();
    for(const e of all){const keys=[...(e.id?[`id:${e.id}`,`msg:${e.id}`]:[]),...e.mids.flatMap(m=>[`msg:${m}`,`id:${m}`])];let found=[...new Set(keys.map(k=>keyMap.get(k)).filter(Boolean))],x=found[0];if(!x){x={events:[],keys:new Set()};grouped.push(x);}for(const other of found.slice(1)){x.events.push(...other.events);for(const k of other.keys){x.keys.add(k);keyMap.set(k,x);}grouped.splice(grouped.indexOf(other),1);}x.events.push(e);for(const k of keys){x.keys.add(k);keyMap.set(k,x);} }
    const rank=e=>(e.precision==="reported"?20:e.precision==="estimated"?10:0)+(e.kind==="sqlite"?3:e.kind==="v2"?2:1);const events=grouped.map(x=>x.events.sort((a,b)=>rank(b)-rank(a)||b.tokens.total_tokens-a.tokens.total_tokens)[0]);
    let started=null,ended=null;for(const r of g.records){started=earliest(started,r.started);ended=latest(ended,r.ended);} const totals=counters(), models=new Map(),buckets=[];let measured=0,estimated=false;for(const e of events){started=earliest(started,e.when);ended=latest(ended,e.end);if(e.precision==="unavailable")continue;measured++;estimated ||= e.precision==="estimated";add(totals,e.tokens);if(!models.has(e.model))models.set(e.model,counters());add(models.get(e.model),e.tokens);buckets.push({model:e.model,timestamp:e.when,...e.tokens});}
    const model_usage=[...models].map(([model,t])=>({model,...t})).sort((a,b)=>b.total_tokens-a.total_tokens||a.model.localeCompare(b.model));const projectRecord=g.records.find(r=>r.project);const project=projectRecord? wsl.mapWslCwdToUnc(projectRecord.project,projectRecord.files[0])||projectRecord.project:null;const files=[...new Set(g.records.flatMap(r=>r.files))].sort();return {identity:`kiro:${id}`,files,session_id:id,project_ref:project,model:model_usage[0]?.model||"kiro-cli-agent",started_at:started,ended_at:ended,tokens:totals,total_tokens:totals.total_tokens,model_usage,usage_buckets:buckets.sort((a,b)=>a.timestamp.localeCompare(b.timestamp)),active_ms:0,usage_events:measured,usage_precision:measured?(estimated||measured!==events.length?"estimated":"reported"):"unavailable",usage_time_precision:"event",cost_source:"model_pricing",provenance:measured!==events.length||g.records.some(r=>r.partial)?"kiro-cli:partial":"kiro-cli"};
  }).filter(r=>r.started_at||r.ended_at).sort((a,b)=>(a.started_at||"").localeCompare(b.started_at||"")||a.identity.localeCompare(b.identity));
}
async function scan(files,env=process.env,context={}){const records=[];let skipped=0;for(const f of canon(files)){try{let parsed;if(/\.sqlite3$|\.db$|\.sqlite$/i.test(f)){parsed=await database(f,env,context);}else if(path.basename(f)==="messages.jsonl"&&/^sess_.+/.test(path.basename(path.dirname(f))))parsed=[await v2(f)];else if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i.test(path.basename(f)))parsed=[await legacy(f)];else continue;if(parsed.some(r=>!r||r.partial))skipped++;records.push(...parsed.filter(Boolean));}catch{skipped++;}}const out=merge(records);Object.defineProperty(out,"skippedFiles",{value:skipped,enumerable:false});return out;}
module.exports={discover,scan,dependencies,modelName};
