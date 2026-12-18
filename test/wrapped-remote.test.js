"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readAccountYear } = require("../src/lib/wrapped-remote");
const { renderWrappedHtml } = require("../src/lib/wrapped-html");
const { parseArgs } = require("../src/commands/wrapped");
const { createLocalApiHandler } = require("../src/lib/local-api");

const base = { year: 2026, tzOffsetMinutes: 480 };
const range = { from: "2026-01-01", to: "2026-12-31" };
const totals = { total_tokens: 40, conversation_count: 3 };
const report = {
  ...range, year: 2026, daily: [{ day:"2026-05-03", ...totals }],
  sources:[{ source:"codex", models:[{model:"gpt-5", totals}] }],
  devices:[
    { platform:"MacIntel", total_tokens:30, device_name:"private-device", id:"private-id" },
    { platform:"private-hostname", total_tokens:22 },
  ],
  account_sources:[],
};

test("CLI account fallback is distinct from a local export and never adds per-device activity to the total", async () => {
  assert.equal(parseArgs(["--account","--html"]).account,true);
  assert.throws(()=>parseArgs(["--local","--account"]),/cannot be combined/);
  const calls = [];
  const read = async (kind,params) => {
    calls.push(kind);
    assert.equal(params.tz_offset_minutes,"480");
    assert.equal(params.device_id,undefined);
    if (kind === "wrapped") throw Object.assign(new Error(),{status:404});
    if (kind === "daily") return { ...range, data:report.daily };
    if (kind === "devices") return { ...range, devices:report.devices };
    if (kind === "model-breakdown") return { ...range, sources:report.sources };
    assert.fail(kind);
  };
  const userId = "private-user";
  const publicIdentity = {
    baseUrl:"https://example.invalid", userId,
    fetchImpl:async () => Response.json({
      from:"1970-01-01", to:"2026-12-18", total_entries:465,
      me:{ user_id:userId, display_name:"private-profile", rank:3, total_tokens:120 },
      entries:[{ user_id:"private-peer",display_name:"private-name",rank:1,total_tokens:400 }],
      tools:[{source:"codex",tokens:600,users:43}],
    }),
  };
  const summary=await readAccountYear({...base,read,publicIdentity});
  assert.deepEqual(calls,["wrapped","daily","model-breakdown","devices"]);
  assert.equal(summary.totals.tokens,40);
  assert.equal(summary.peak_hour,null);
  assert.equal(summary.community.rank,3);
  const html=renderWrappedHtml(summary,{startAtAward:true});
  assert.doesNotMatch(html,/private-(?:device|id|hostname|peer|name|profile|user)/);
  const payload=JSON.parse(html.match(/__TOKENTRACKER_WRAPPED__ = (.*);/)[1]);
  assert.equal(payload.startAtAward,true);
  assert.equal(payload.data.scope,"account");
  assert.deepEqual(payload.data.hourly,[]);
  assert.deepEqual(payload.data.devices.map(d=>d.platform),["macOS","Device"]);
  assert.deepEqual(payload.data.community.peers,[{rank:1,total_tokens:400}]);
});

test("anonymous or hidden standings never reveal an identity or award a rank", async () => {
  for(const flags of [{is_anonymous:true},{is_public:false},{user_id:"someone-else"},{period:"month"}]){
    const identity={baseUrl:"https://example.invalid",userId:"user",fetchImpl:async()=>Response.json({
      total_entries:100,entries:[],me:{user_id:"user",rank:1,total_tokens:10,...flags},
    })};
    const result = await readAccountYear({...base,read:async()=>report, publicIdentity:identity});
    assert.equal(result.community.rank,null);
  }
});

test("access denial cannot silently turn into a different dataset", async () => {
  for(const status of [401,402,403,409,429,500]){
    const requests=[];
    const read=async kind=>{requests.push(kind);throw Object.assign(new Error(),{status});};
    await assert.rejects(readAccountYear({...base,read}),{status});
    assert.deepEqual(requests,["wrapped"]);
  }
});

test("unconfirmed backend keeps the account session and upload progress unchanged", async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"wrapped-cloud-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const files={
    "cloud-sync-pref.json":{enabled:true},"queue.state.json":{offset:101},
    "runtime-instance.json":{fingerprint:"old"},"relay-cookies.json":{},
  };
  for(const [file,content] of Object.entries(files))fs.writeFileSync(path.join(dir,file),JSON.stringify(content));
  const api=createLocalApiHandler({queuePath:path.join(dir,"queue.jsonl"),trackerDataDir:dir});
  await assert.rejects(api.readAccountYear(base),/Confirm your active cloud account/);
  for(const [file,content] of Object.entries(files))assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,file))),content);
});
