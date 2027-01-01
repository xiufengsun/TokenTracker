import {UsageOverview} from "./UsageOverview";
import React from "react";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {act,cleanup,fireEvent,render,screen,renderHook} from "@testing-library/react";
import {setCopyLocale} from "../../../lib/copy";
import {MANUAL_DOT_KEY,makeManualDotEstimate,validateManualDotEstimate,projectManualDotEstimate,manualDotLocalRank,readManualDotEstimate,writeManualDotEstimate} from "../../../lib/manual-dot-estimate";
import {useManualDotEstimate} from "../../../hooks/useManualDotEstimate";
import {ManualDotEstimateBadge,ManualDotEstimateEditor} from "./ManualDotEstimate";
vi.mock("../../../hooks/useTokenFormat.js",()=>({useTokenFormat:()=>({formatTokens:String,formatTokensTooltip:String})}));
vi.mock("../../../hooks/useTheme.js",()=>({useTheme:()=>({resolvedTheme:"dark"})}));
const now=Date.parse("2026-12-30T13:40:00Z");
const input={from:"2026-12-27",to:"2026-12-30",tokens:"1000000000",excludesLocal:true};
const r=makeManualDotEstimate(input,now);
const project=(range={})=>projectManualDotEstimate(r,{enabled:true,from:"2026-12-27",to:"2026-12-30",timeZone:"UTC",now,localTotal:10000,...range});
beforeEach(()=>{localStorage.removeItem(MANUAL_DOT_KEY);setCopyLocale("en");});
afterEach(()=>{cleanup();vi.useRealTimers();localStorage.removeItem(MANUAL_DOT_KEY);setCopyLocale("en");});
describe("manual Dot is self-reported interval data, not official buckets",()=>{
 it("default requires explicit dates, positive whole count and distinct local attestation",()=>{
  expect(makeManualDotEstimate({},now)).toBeNull();expect(makeManualDotEstimate({...input,from:"2026-02-31"},now)).toBeNull();
  expect(makeManualDotEstimate({...input,to:"2026-12-31"},now)).toBeNull();
  expect(makeManualDotEstimate({...input,excludesLocal:false},now)).toBeNull();
  for(const tokens of ["1e9","1,000","0","-1","1.5","9007199254740992"])expect(makeManualDotEstimate({...input,tokens},now)).toBeNull();
  expect(r).toMatchObject({version:1,tokens:1000000000,from:input.from,to:input.to});
  expect(Object.keys(r).sort()).toEqual(["excludesLocal","from","savedAt","to","tokens","version"]);
 });
 it("only a complete period projection adds a separately labelled approximate local sum",()=>{
  expect(project()).toMatchObject({kind:"manual",state:"full",value:1000000000,combined:1000010000});
  expect(project({from:"2026-12-01",to:"2026-12-31"}).value).toBe(1000000000);
  expect(project({localTotal:null}).combined).toBeNull();
  expect(project({localTotal:Number.MAX_SAFE_INTEGER}).combined).toBeNull();
  expect(project({enabled:false})).toBeNull();
 });
 it("partial, outside and unknown dates hide amount and combined with no day allocation",()=>{
  expect(project({from:"2026-12-29"})).toMatchObject({state:"partial",value:null,combined:null});
  expect(project({from:"2026-12-31",to:"2026-12-31"})).toMatchObject({state:"outside",value:null});
  expect(project({from:null})).toMatchObject({state:"unavailable",value:null});
  expect(project({timeZone:"Asia/Singapore"})).toMatchObject({state:"partial",value:null});
  expect(project({timeZone:"Asia/Singapore",to:"2026-12-31"})).toMatchObject({state:"full",value:1000000000});
  expect(project({customTimes:{start:"03:00",end:"23:59"}})).toMatchObject({state:"partial",value:null});
 });
 it("fixed offset and DST ranges do not assume local midnight is UTC midnight",()=>{
  expect(project({timeZone:null,offsetMinutes:345})).toMatchObject({state:"partial",value:null});
  const dst=makeManualDotEstimate({from:"2026-03-08",to:"2026-03-08",tokens:"101",excludesLocal:true},now);
  expect(projectManualDotEstimate(dst,{enabled:true,from:dst.from,to:dst.to,timeZone:"America/New_York",now})).toMatchObject({state:"partial",value:null});
 });
 it("local hypothetical ranking uses only complete safe measured model counts, ties shared",()=>{
  expect(manualDotLocalRank(project(),[1000000000,1000000001,1])).toBe(2);
  expect(manualDotLocalRank(project(),[1,NaN])).toBeNull();
  expect(manualDotLocalRank(project({from:"2026-12-28"}),[1])).toBeNull();
 });
 it("malformed local storage, future save and storage denial fail closed",()=>{
  localStorage.setItem(MANUAL_DOT_KEY,"{}");expect(readManualDotEstimate(localStorage,now)).toBeNull();
  expect(validateManualDotEstimate({...r,savedAt:"2026-12-31T00:00:00.000Z"},now)).toBeNull();
  expect(writeManualDotEstimate({setItem(){throw Error("denied");}},r,now)).toBe(false);
 });
 it("hook hides private storage record outside the verified local scope; never calls fetch",()=>{
  vi.setSystemTime(now);
  const fetchMock=vi.fn();vi.stubGlobal("fetch",fetchMock);
  const h=renderHook(({enabled})=>useManualDotEstimate(enabled),{initialProps:{enabled:true}});
  act(()=>expect(h.result.current.save(input)).toBe(true));expect(h.result.current.record.tokens).toBe(1000000000);
  h.rerender({enabled:false});expect(h.result.current.record).toBeNull();expect(h.result.current.save(input)).toBe(false);
  h.rerender({enabled:true});expect(h.result.current.record.tokens).toBe(1000000000);
  act(()=>expect(h.result.current.clear()).toBe(true));expect(localStorage.getItem(MANUAL_DOT_KEY)).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();vi.unstubAllGlobals();
 });
 it("editor starts blank rather than applying 1B or guessing dates; valid user input can save and clear",()=>{
  const save=vi.fn(()=>true),clear=vi.fn(()=>true);
  const v=render(React.createElement(ManualDotEstimateEditor,{enabled:true,record:null,onSave:save,onClear:clear}));
  expect(screen.getByLabelText("From (UTC)")).toHaveValue("");expect(screen.getByLabelText("Approximate Tokens")).toHaveValue("");
  fireEvent.change(screen.getByLabelText("From (UTC)"),{target:{value:input.from}});
  fireEvent.change(screen.getByLabelText("Through (UTC, inclusive)"),{target:{value:input.to}});
  fireEvent.change(screen.getByLabelText("Approximate Tokens"),{target:{value:input.tokens}});
  fireEvent.click(screen.getByRole("checkbox"));fireEvent.submit(screen.getByRole("button",{name:"Save estimate"}).closest("form"));
  expect(save).toHaveBeenCalledWith(input);v.rerender(React.createElement(ManualDotEstimateEditor,{enabled:true,record:r,onSave:save,onClear:clear}));
  fireEvent.click(screen.getByRole("button",{name:"Remove estimate"}));expect(clear).toHaveBeenCalledOnce();
  v.rerender(React.createElement(ManualDotEstimateEditor,{enabled:false,record:r,onSave:save,onClear:clear}));expect(screen.queryByTestId("manual-dot-editor")).toBeNull();
 });
 it("badge makes approx and provenance explicit, never fabricates pricing or requests; partial hides values",function(){
  const v=render(React.createElement(ManualDotEstimateBadge,{projection:project(),rank:1,showCombined:true}));
  expect(screen.getByTestId("manual-dot-value")).toHaveTextContent("≈1000000000");
  expect(screen.getByTestId("manual-dot-combined")).toHaveTextContent("≈1000010000");
  expect(screen.getByTestId("manual-dot-local-rank")).toHaveTextContent("#1");
  expect(screen.getByTestId("manual-dot-estimate")).toHaveTextContent("model unknown");
  expect(screen.getByTestId("manual-dot-estimate").textContent).not.toMatch(/\$|USD|requests|%/);
  v.rerender(React.createElement(ManualDotEstimateBadge,{projection:project({from:"2026-12-29"}),rank:1,showCombined:true}));
  expect(screen.queryByTestId("manual-dot-value")).toBeNull();expect(screen.queryByTestId("manual-dot-combined")).toBeNull();expect(screen.queryByTestId("manual-dot-local-rank")).toBeNull();
 });
});

it("actual overview keeps local measured totals and normal model rank, displays approximate Dot only in private model list",function(){
 const controls={enabled:true,record:r,save:vi.fn(),clear:vi.fn(),projection:project()};
 const fleetData=[{source:"codex",label:"CODEX",usage:10000,totalPercent:"100",usd:1,models:[{name:"sol",id:"sol",usage:10000,share:100,cost:1}]}];
 const page=extra=>React.createElement(UsageOverview,{period:"day",periods:["day"],summaryValue:"10000",summaryLabel:"Measured Tokens",summaryCostValue:"$1",fleetData,manualDot:controls,...extra});
 const v=render(page());expect(screen.getByTestId("manual-dot-overview-total")).toHaveTextContent("≈1000010000");
 expect(screen.queryByTestId("manual-dot-editor")).toBeNull();
 const all=screen.getByRole("button",{name:/all/i});fireEvent.click(all);
 const row=screen.getByTestId("manual-dot-model-row");expect(row).toHaveTextContent("≈1000000000");expect(row.textContent).not.toMatch(/\$|%|USD/);
 expect(row.nextElementSibling).toHaveTextContent("sol");
 expect(screen.queryByTestId("manual-dot-editor")).toBeNull();fireEvent.click(row.querySelector("button"));
 expect(screen.getByTestId("manual-dot-editor")).toBeVisible();
 v.rerender(page({manualDot:null}));expect(screen.queryByTestId("manual-dot-model-row")).toBeNull();expect(screen.queryByTestId("manual-dot-overview-total")).toBeNull();
});

it("does not reuse a saved non-overlap attestation after editing any estimate input",()=>{
 const save=vi.fn(()=>true);
 render(React.createElement(ManualDotEstimateEditor,{enabled:true,record:r,onSave:save,onClear:vi.fn()}));
 const checkbox=screen.getByRole("checkbox");
 const form=screen.getByRole("button",{name:"Save estimate"}).closest("form");
 expect(checkbox).toBeChecked();
 for(const [label,value] of [["Approximate Tokens","999"],["From (UTC)","2026-12-26"],["Through (UTC, inclusive)","2026-12-29"]]){
   fireEvent.change(screen.getByLabelText(label),{target:{value}});
   expect(checkbox).not.toBeChecked();
   fireEvent.submit(form);
   expect(save).not.toHaveBeenCalled();
   fireEvent.click(checkbox);
   expect(checkbox).toBeChecked();
 }
 fireEvent.submit(form);
 expect(save).toHaveBeenCalledOnce();expect(save).toHaveBeenCalledWith({from:"2026-12-26",to:"2026-12-29",tokens:"999",excludesLocal:true});
});
