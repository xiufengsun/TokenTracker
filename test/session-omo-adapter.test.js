"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const {discover,scan,dependencies,normalizedUsage}=require("../src/lib/session-omo-adapter");
const {parseOmoIncremental}=require("../src/lib/rollout");
const at=Date.UTC(2026,11,30,12,0,0);
const header=(id,time=at,cwd="/fixture/project")=>({type:"session",id,timestamp:new Date(time).toISOString(),cwd});
function msg(id,{responseId,model="grok-4.6",input=10,output=5,cacheRead=3,cacheWrite=2,reasoning=4,totalTokens,time=at+1000,role="assistant",extra={}}={}) {
  const usage={input,output,cacheRead,cacheWrite,reasoning};
  if(totalTokens!==undefined)usage.totalTokens=totalTokens;
  return {type:"message",id,timestamp:new Date(time).toISOString(),message:{role,model,responseId,timestamp:time,usage,content:["PRIVATE_FIXTURE_PROMPT"],...extra}};
}
async function write(root,name,records,finalNewline=true){
  const file=path.join(root,".omo","agent","sessions","--p--",name);
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,records.map(x=>JSON.stringify(x)).join("\n")+(finalNewline?"\n":""));
  return file;
}
async function fixture(fn){
  const home=await fs.mkdtemp(path.join(os.tmpdir(),"tt-omo-adapter-"));
  try{return await fn(home);}finally{await fs.rm(home,{recursive:true,force:true});}
}
const complete={claudeResponseIds:new Set(),claudeOwnershipComplete:true};

test("fixture home discovery ignores live override and includes every nested dependency",()=>fixture(async home=>{
  const main=await write(home,"main.jsonl",[header("main")]);
  const nested=await write(home,"main/advisors/deep.jsonl",[header("child")]);
  const notes=path.join(path.dirname(main),"notes.md");await fs.writeFile(notes,"ignored");
  const other=path.join(home,"other");await fs.mkdir(other);
  const discovered=discover(home,{TOKENTRACKER_OMO_AGENT_DIR:other},{machineHome:os.homedir()});
  assert.deepEqual(new Set(discovered),new Set([main,nested]));assert.deepEqual(dependencies(discovered),discovered);
}));
test("shared explicit OmO/OMP root not claimed",()=>fixture(async home=>{
  await write(home,"s.jsonl",[header("s")]);
  const agent=path.join(home,".omo","agent");
  assert.deepEqual(discover(home,{HOME:home,TOKENTRACKER_OMO_AGENT_DIR:agent,TOKENTRACKER_OMP_AGENT_DIR:agent},{machineHome:home}),[]);
}));
test("normalization follows upstream explicit-zero reasoning and avoids double output charging",()=>{
  assert.equal(normalizedUsage({input:1,output:9,reasoning:4}).total_tokens,10);
  const raw=normalizedUsage({input:1,output:9,reasoningTokens:0,reasoning:4});assert.equal(raw.reasoning_output_tokens,0);
  assert.equal(normalizedUsage({input:1,output:9,reasoningTokens:"bad",reasoning:4}).reasoning_output_tokens,4);
});
test("main plus arbitrary-depth child contributes to main only, using main ID/cwd and event times",()=>fixture(async home=>{
  const main=await write(home,"main.jsonl",[header("main"),msg("m1")]);
  const nested=await write(home,"main/advisors/deep.jsonl",[header("child",at+10000,"/private-child"),msg("m2",{model:"claude-sonnet",time:at+12000})],false);
  const rows=await scan([nested,main],{},complete);
  assert.equal(rows.length,1);const row=rows[0];
  assert.equal(row.session_id,"main");assert.equal(row.project_ref,"/fixture/project");
  assert.equal(row.model,"mixed");assert.equal(row.total_tokens,40);assert.equal(row.tokens.reasoning_output_tokens,8);
  assert.equal(row.usage_events,2);assert.equal(row.model_usage.length,2);assert.equal(row.usage_buckets.length,2);
  assert.equal(row.usage_buckets[1].timestamp,new Date(at+12000).toISOString());
  assert.equal(row.active_ms,0);assert.equal(row.usage_precision,"reported");assert.equal(row.usage_time_precision,"event");
  assert.equal(JSON.stringify(row).includes("PRIVATE_FIXTURE_PROMPT"),false);
  assert.equal(JSON.stringify(row).includes("m1"),false);
  assert.equal(JSON.stringify(row).includes("/private-child"),false);
}));
test("same session ID copy and different-session fork deduplicate shared entry ID in original time order",()=>fixture(async home=>{
  const shared=msg("shared-entry");
  const original=await write(home,"z-original.jsonl",[header("original",at),shared]);
  const copy=await write(home,"y-copy.jsonl",[header("original",at),shared]);
  const fork=await write(home,"a-fork.jsonl",[header("fork",at+500),shared,msg("fork-only",{time:at+3000})]);
  const rows=await scan([fork,copy,original],{},complete);
  assert.equal(rows.length,2);assert.equal(rows.find(r=>r.session_id==="original").total_tokens,20);
  assert.equal(rows.find(r=>r.session_id==="fork").total_tokens,20);
  assert.equal(rows.reduce((n,r)=>n+r.usage_events,0),2);
  assert.equal(rows.find(r=>r.session_id==="original").files.length,2);
}));
test("confirmed Claude-owned response excluded, genuine OmO response kept",()=>fixture(async home=>{
  const f=await write(home,"s.jsonl",[header("s"),msg("mirror",{responseId:"msg_claude"}),msg("native",{responseId:"msg_omo",time:at+2000})]);
  const [row]=await scan([f],{},{claudeResponseIds:new Set(["msg_claude"]),claudeOwnershipComplete:true});
  assert.equal(row.total_tokens,20);assert.equal(row.provenance.excluded_claude_mirrors,1);
  assert.equal(row.usage_precision,"reported");assert(!JSON.stringify(row).includes("msg_claude"));assert(!JSON.stringify(row).includes("msg_omo"));
}));
test("uncertain cross-source ownership is unavailable, not invented or double-counted",()=>fixture(async home=>{
  const f=await write(home,"s.jsonl",[header("s"),msg("unknown",{responseId:"unknown-owner"}),msg("dual",{responseId:"dual-owner",time:at+2000}),msg("known",{responseId:"omo-owner",time:at+3000}),msg("plain",{time:at+4000})]);
  const [row]=await scan([f],{},{claudeOwnershipComplete:false,claudeResponseIds:new Set(["dual-owner"]),omoResponseIds:new Set(["dual-owner","omo-owner"])});
  assert.equal(row.total_tokens,40);assert.equal(row.usage_events,2);assert.equal(row.usage_precision,"unavailable");assert.equal(row.provenance.excluded_ambiguous,2);
  assert(!JSON.stringify(row).includes("unknown-owner"));assert(!JSON.stringify(row).includes("omo-owner"));
}));
test("same response ID across distinct entries deduplicated, conflicting amounts fail closed",()=>fixture(async home=>{
  const f=await write(home,"s.jsonl",[header("s"),msg("a",{responseId:"copy-response"}),msg("b",{responseId:"copy-response",time:at+2000}),msg("c",{responseId:"conflict-response"}),msg("d",{responseId:"conflict-response",input:9})]);
  const [row]=await scan([f],{},complete);
  assert.equal(row.total_tokens,20);assert.equal(row.usage_events,1);assert.equal(row.provenance.excluded_duplicates,1);assert.equal(row.provenance.excluded_ambiguous,2);
}));
test("same entry ID conflicting response attribution cannot bypass mirror suppression",()=>fixture(async home=>{
  const f=await write(home,"s.jsonl",[header("s"),msg("same",{responseId:"claude-owned"}),msg("same")]);
  const [row]=await scan([f],{},{claudeResponseIds:new Set(["claude-owned"]),claudeOwnershipComplete:true});
  assert.equal(row.total_tokens,0);assert.equal(row.usage_precision,"unavailable");assert.equal(row.provenance.excluded_ambiguous,2);
}));
test("not accounting user, model_usage aggregate, missing identity or invalid timestamp",()=>fixture(async home=>{
  const noId=msg(null);
  const placeholder=msg("placeholder");placeholder.timestamp="invalid";placeholder.message.timestamp=1;
  const f=await write(home,"s.jsonl",[header("s"),msg("user",{role:"user"}),{type:"model_usage",id:"aggregate",usage:{input:999,output:999}},noId,placeholder,msg("valid")]);
  const [row]=await scan([f],{},complete);
  assert.equal(row.total_tokens,20);assert.equal(row.usage_events,1);assert.equal(row.provenance.excluded_invalid_usage,2);
  assert.equal(row.usage_precision,"unavailable");
}));
test("same canonical file repeated is only counted once and unreadable discovered file fails inventory",()=>fixture(async home=>{
  const f=await write(home,"s.jsonl",[header("s"),msg("x")]);
  const [row]=await scan([f,f],{},complete);assert.equal(row.total_tokens,20);
  await fs.unlink(f);await assert.rejects(scan([f],{},complete),{code:"OMO_INVENTORY_INCOMPLETE"});
}));
test("canonical hourly parser parity for valid independent OmO events",()=>fixture(async home=>{
  const f=await write(home,"s.jsonl",[header("s"),msg("x",{input:100,output:30,cacheRead:5,cacheWrite:7,reasoning:12,totalTokens:142}),msg("y",{input:11,output:7,cacheRead:2,cacheWrite:0,reasoning:3})]);
  const q=path.join(home,"synthetic-queue.jsonl");
  const cursors={version:1,files:{},updatedAt:null};
  await parseOmoIncremental({sessionFiles:[f],cursors,queuePath:q,env:{HOME:home}});
  const [row]=await scan([f],{},complete);
  const hourly=(await fs.readFile(q,"utf8")).trim().split("\n").map(JSON.parse);
  for(const field of Object.keys(row.tokens))assert.equal(row.tokens[field],hourly.reduce((s,x)=>s+x[field],0),field);
  assert.equal(row.total_tokens,162);assert.equal(row.tokens.reasoning_output_tokens,15);
}));
