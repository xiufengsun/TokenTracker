"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { discover, scan, dependencies } = require("../src/lib/session-qoder-adapter");

const now = 1798700000000;
const assistant = (sid, id, time, usage, model = "auto") => ({
  type: "assistant", sessionId: sid, timestamp: time, cwd: "/fixture/work",
  message: { id, role: "assistant", model, usage, content: "PRIVATE synthetic fixture sentinel" }
});
const temp = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qoder-adapter-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
function jsonl(root, rel, vals) {
  const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive:true });
  fs.writeFileSync(f, vals.map(r => typeof r === "string" ? r : JSON.stringify(r)).join("\n"));
  return f;
}
function sqlite(root, rel, rows) {
  const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive:true });
  const db = new DatabaseSync(f); db.exec(`
    CREATE TABLE chat_message(id TEXT,session_id TEXT,request_id TEXT,token_info TEXT,model_info TEXT,gmt_create INTEGER,role TEXT);
    CREATE TABLE chat_record(request_id TEXT,extra TEXT);
    CREATE TABLE chat_session(session_id TEXT,preferred_model_info TEXT,project_uri TEXT,project_name TEXT);
  `);
  const s = db.prepare("INSERT INTO chat_message VALUES(?,?,?,?,?,?,?)");
  for (const [id,sid,t,p,c,o,m] of rows) s.run(id,sid,id,JSON.stringify({prompt_tokens:p,cached_tokens:c,completion_tokens:o}),JSON.stringify({model_key:m}),t,"assistant");
  db.prepare("INSERT INTO chat_session VALUES(?,?,?,?)").run("same",null,"file:///fixture/work","work");
  db.close(); return f;
}
test("intl and CN discovery isolated; fixture ignores live paths; WAL dependency",async t=>{
  const root=temp(t);
  const a=jsonl(root,".qoder/projects/x/a.jsonl",[]);
  const b=jsonl(root,".qoder-cn/projects/x/b.jsonl",[]);
  const d=sqlite(root,"AppData/Roaming/Qoder/SharedClientCache/cache/db/local.db",[]);
  const c=sqlite(root,"AppData/Roaming/QoderCN/SharedClientCache/cache/db/local.db",[]);
  const env={QODER_PROJECTS_DIR:"NO_REAL_PATH",QODER_CN_HOME:"NO_REAL_PATH",APPDATA:"NO_REAL_PATH"};
  // Discovery preserves lexical paths so the caller can reject nested symlinks.
  // Compare real identities, not OS-dependent /var versus /private/var spelling.
  assert.deepEqual((await discover(root,env,{platform:"win32",machineHome:"fixture-not-machine"})).map(f=>fs.realpathSync(f)).sort(),[a,d].map(f=>fs.realpathSync(f)).sort());
  assert.deepEqual((await discover(root,env,{platform:"win32",source:"qoder-cn",machineHome:"fixture-not-machine"})).map(f=>fs.realpathSync(f)).sort(),[b,c].map(f=>fs.realpathSync(f)).sort());
  assert.deepEqual(dependencies([a,d]),[a,d,d+"-wal"]);
});
test("new tokens, inclusive cache, switch-time auto resolution, explicit Cn BYOK model; invalid timestamps dropped",async t=>{
  const root=temp(t);
  const f=jsonl(root,"sessions/a.jsonl",[
    {type:"runtime-config",sessionId:"s",timestamp:now,model:"qoder-custom-12345678-1234-1234-1234-123456789abc/glm-5.3-flash"},
    assistant("s","a",now+1,{input_tokens:100,cache_read_input_tokens:20,cache_creation_input_tokens:10,output_tokens:5,context_usage_ratio:.3}),
    assistant("s","b",now+2,{input_tokens:10,cache_read_input_tokens:30,cache_creation_input_tokens:2,output_tokens:3}),
    {type:"runtime-config",sessionId:"s",timestamp:now+3,model:"qmodel_38max"},
    assistant("s","c",now+4,{input_tokens:20,output_tokens:4}),
    assistant("s","bad",1e20,{input_tokens:1000000}),
    "{broken line",
  ]);
  const [r]=await scan([f],{},{source:"qoder-cn"});
  assert.equal(r.source,"qoder-cn"); assert.equal(r.model,"mixed"); assert.equal(r.total_tokens,174);
  assert.equal(r.tokens.input_tokens,100); assert.equal(r.tokens.cached_input_tokens,50); assert.equal(r.tokens.cache_creation_input_tokens,12); assert.equal(r.tokens.output_tokens,12);
  assert.deepEqual(r.model_usage.map(x=>[x.model,x.total_tokens]),[["glm-5.3-flash",150],["qmodel_38max",24]]);
  assert.equal(r.usage_events,3); assert.equal(r.usage_buckets.length,3);
  assert.equal(r.active_ms,0); assert.equal(r.usage_precision,"reported");
  assert.equal(r.started_at,new Date(now+1).toISOString()); assert.equal(r.ended_at,new Date(now+4).toISOString());
  assert.ok(!JSON.stringify(r).includes("PRIVATE synthetic fixture sentinel"));
});
test("legacy and v2 stable message overlap once; retain distinct older DB activity and actual DB counts for credit-only mirror",async t=>{
  const root=temp(t);
  const d=sqlite(root,"legacy.db",[
    ["same-id","same",now-10,100,40,20,"db-old"],
    ["legacy-only","same",now-5,15,5,2,"db-old"],
    ["credit-mirror","same",now+6,10,2,2,"db-old"],
  ]);
  const f=jsonl(root,"projects/p/same.jsonl",[
    assistant("same","same-id",now-10,{input_tokens:100,cache_read_input_tokens:40,output_tokens:20,context_usage_ratio:.4},"modern"),
    assistant("same","new-only",now+4,{input_tokens:1,output_tokens:2},"modern"),
    assistant("same","credit-mirror",now+6,{credits:.2,billable:false},"modern")
  ]);
  const before=fs.readFileSync(d);
  const [r]=await scan([d,f],{});
  assert.deepEqual(fs.readFileSync(d),before,"SQLite source unchanged");
  assert.equal(r.total_tokens,152); assert.equal(r.usage_events,4); assert.equal(r.files.length,2);
  assert.deepEqual(r.model_usage.map(x=>[x.model,x.total_tokens]),[["modern",123],["db-old",29]]);
  assert.equal(r.session_id,"same"); assert.equal(r.provenance.unavailable_events,0);
});
test("main copy precedence, streamed last-wins, distinct idless records, no inferred IDs, no fake credits conversion",async t=>{
  const root=temp(t);
  const a=jsonl(root,"p/main.jsonl",[
    assistant("s","a",now,{input_tokens:1},"auto"),assistant("s","a",now,{input_tokens:5},"auto"),
    assistant("s",null,now+1,{input_tokens:2},"auto"),assistant("s",null,now+1,{input_tokens:2},"auto"),
    assistant("credit","credit",now,{credits:.25,billable:false},"qfmodel"),
    assistant("cancel","cancel",now,{credits:1e-9,billable:false},"qfmodel"),
    assistant(null,null,now,{input_tokens:10},""),
  ]);
  const b=jsonl(root,"p/subagents/a.jsonl",[assistant("s","a",now,{input_tokens:50},"auto"),assistant("s","sub",now+3,{input_tokens:3},"auto")]);
  const rows=await scan([a,b],{});
  const r=rows.find(x=>x.session_id==="s"); assert.equal(r.total_tokens,12); assert.equal(r.usage_events,4); assert.equal(r.model,"auto");
  const c=rows.find(x=>x.session_id==="credit"); assert.equal(c.usage_precision,"unavailable"); assert.equal(c.total_tokens,0); assert.equal(c.usage_events,1); assert.deepEqual(c.usage_buckets,[]);
  assert.equal(c.provenance.unavailable_events,1); assert.ok(!rows.some(x=>x.session_id==="cancel"));
  assert.equal(rows.find(x=>x.session_id===null).model,"qoder-agent");
  const cn=await scan([a,b],{},{source:"qoder-cn"});
  assert.notEqual(cn.find(x=>x.session_id==="s").identity,r.identity);
});
test("unreadable DB fails scan rather than returning silently empty",async t=>{
  const root=temp(t), f=path.join(root,"bad.db"); fs.writeFileSync(f,"bad fixture data");
  await assert.rejects(scan([f],{},{readDb:async()=>{throw Error("synthetic locked DB")}}),/locked DB/);
});

test("both Windows mode includes independent mock WSL and native transcript roots; explicit override remains authoritative",async t=>{
  const root=temp(t);
  const native=jsonl(root,".qoder/projects/p/native.jsonl",[]);
  const wsl=jsonl(root,"mock-wsl/projects/p/wsl.jsonl",[]);
  const env={APPDATA:path.join(root,"AppData","Roaming"),TOKENTRACKER_WSL_MODE:"both"};
  const deps={discoverWslHome:(dir)=>dir===".qoder"?path.join(root,"mock-wsl"):null};
  assert.deepEqual((await discover(root,env,{platform:"win32",machineHome:root,deps})).map(f=>fs.realpathSync(f)).sort(),[native,wsl].map(f=>fs.realpathSync(f)).sort());
  assert.deepEqual((await discover(root,{...env,QODER_PROJECTS_DIR:path.dirname(native)},{platform:"win32",machineHome:root,deps})).map(f=>fs.realpathSync(f)),[native].map(f=>fs.realpathSync(f)));
});
test("partial credit coverage explicitly separates unavailable events and never infers USD",async t=>{
  const root=temp(t);
  const f=jsonl(root,"p/s.jsonl",[
    assistant("s","r",now,{input_tokens:5,output_tokens:1},"measured"),
    assistant("s","c",now+1,{credits:0,original_credits:.25,billable:false},"credit-only")
  ]);
  const [r]=await scan([f],{});
  assert.equal(r.total_tokens,6); assert.equal(r.usage_events,2); assert.equal(r.provenance.reported_events,1); assert.equal(r.provenance.unavailable_events,1);
  assert.equal(r.model,"mixed"); assert.equal(r.model_usage.length,1); assert.equal(r.usage_buckets.length,1);
  assert.ok(!JSON.stringify(r).includes('"credits":'));
  assert.ok(!Object.hasOwn(r,"total_cost_usd"));
});
