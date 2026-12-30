// Local-only self-reported Dot usage. Never feed this into official usage, sync,
// export, public rankings, request counters, costs, or daily/hourly chart data.
import { getBrowserTimeZone, getLocalDayKey } from "./timezone";
export const MANUAL_DOT_KEY = "tokentracker.manual-dot-estimate.v1";
const DAY=86400000;
const safe=n=>Number.isSafeInteger(n)&&n>=0;
function dayMs(value) {
  if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time=Date.parse(value+"T00:00:00Z");
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value ? time : NaN;
}
// Find the actual first instant of a display calendar day, including DST.
// The official main branch has no user-selected timezone helper; use its
// current browser date semantics, never fold local dates into UTC by guess.
function dayStart(day, timeZone, offsetMinutes) {
  const nominal=dayMs(day);
  if(!Number.isFinite(nominal))return NaN;
  if(Number.isInteger(offsetMinutes)&&Math.abs(offsetMinutes)<=14*60)return nominal-offsetMinutes*60000;
  const zone=timeZone||getBrowserTimeZone();
  if(!zone)return NaN;
  new Intl.DateTimeFormat("en",{timeZone:zone});
  const key=ms=>getLocalDayKey({date:new Date(ms),timeZone:zone});
  let lo=nominal-2*DAY,hi=nominal+2*DAY;
  while(hi-lo>1){const mid=Math.floor((hi+lo)/2);if(key(mid)<day)lo=mid;else hi=mid;}
  return key(hi)===day?hi:NaN;
}
export function validateManualDotEstimate(value, now=Date.now()) {
  if(!value||value.version!==1||!safe(value.tokens)||value.tokens===0||value.excludesLocal!==true||
      typeof value.savedAt!=="string"||!Number.isFinite(Date.parse(value.savedAt))) return null;
  const saved=Date.parse(value.savedAt), from=dayMs(value.from), end=dayMs(value.to);
  if(!Number.isFinite(now)||saved>now||new Date(saved).toISOString()!==value.savedAt||
      !Number.isFinite(from)||!Number.isFinite(end)||from>end||end>Math.floor(saved/DAY)*DAY) return null;
  return {version:1,from:value.from,to:value.to,tokens:value.tokens,excludesLocal:true,savedAt:value.savedAt};
}
export function makeManualDotEstimate(input, now=Date.now()) {
  if(!Number.isFinite(now)||typeof input?.tokens!=="string"||!/^\d{1,16}$/.test(input.tokens)) return null;
  return validateManualDotEstimate({version:1,from:input.from,to:input.to,tokens:Number(input.tokens),excludesLocal:input.excludesLocal,savedAt:new Date(now).toISOString()},now);
}
export function readManualDotEstimate(storage, now=Date.now()) {
  try {const raw=storage?.getItem(MANUAL_DOT_KEY);return raw&&raw.length<=1024?validateManualDotEstimate(JSON.parse(raw),now):null;} catch {return null;}
}
export function writeManualDotEstimate(storage, record, now=Date.now()) {
  if(!storage||!validateManualDotEstimate(record,now)) return false;
  try {storage.setItem(MANUAL_DOT_KEY,JSON.stringify(validateManualDotEstimate(record,now)));return true;} catch {return false;}
}
export function clearManualDotEstimate(storage) {
  try {if(!storage)return false;storage.removeItem(MANUAL_DOT_KEY);return true;} catch {return false;}
}
// Inclusive UTC dates, no distribution across subperiods. Every selected
// calendar range is converted using its actual timezone and custom times.
export function projectManualDotEstimate(record,{enabled=false,from,to,timeZone,offsetMinutes,customTimes=null,localTotal=null,now=Date.now()}={}) {
  if(enabled!==true) return null;
  const valid=validateManualDotEstimate(record,now);
  if(!valid) return null;
  const omitted=state=>({kind:"manual",state,from:valid.from,to:valid.to,savedAt:valid.savedAt,value:null,combined:null});
  if(!Number.isFinite(dayMs(from))||!Number.isFinite(dayMs(to))||from>to) return omitted("unavailable");
  let start,end;
  try {
    start=dayStart(from,timeZone,offsetMinutes);
    end=dayStart(new Date(dayMs(to)+DAY).toISOString().slice(0,10),timeZone,offsetMinutes);
    // Time-qualified custom ranges are intentionally unallocated. The
    // upstream date view has no fold-disambiguated custom-time contract.
    if(customTimes)return omitted("partial");
  } catch {return omitted("unavailable");}
  if(!Number.isFinite(start)||!Number.isFinite(end)||start>=end)return omitted("unavailable");
  const a=dayMs(valid.from),b=dayMs(valid.to)+DAY;
  if(end<=a||start>=b)return omitted("outside");
  if(start>a||end<b)return omitted("partial");
  const total=safe(localTotal)?localTotal+valid.tokens:null;
  return {kind:"manual",state:"full",from:valid.from,to:valid.to,savedAt:valid.savedAt,value:valid.tokens,
    combined:safe(total)?total:null,localTotal:safe(localTotal)?localTotal:null};
}
// Separate local estimate position only; never changes measured model ranks.
// The caller supplies a complete set of verified local model-token counts.
export function manualDotLocalRank(projection, verifiedModelCounts) {
  if(projection?.state!=="full"||!safe(projection.value)||!Array.isArray(verifiedModelCounts)||
      !verifiedModelCounts.every(safe))return null;
  return 1+verifiedModelCounts.filter(value=>value>projection.value).length;
}
