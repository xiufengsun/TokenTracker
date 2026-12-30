import React,{useEffect,useState} from "react";
import {copy} from "../../../lib/copy";
import {useTokenFormat} from "../../../hooks/useTokenFormat.js";
const labels=()=>({
  title:copy("dashboard.manual_dot.title"),
  note:copy("dashboard.manual_dot.note"),
  from:copy("dashboard.manual_dot.from"),
  to:copy("dashboard.manual_dot.to"),
  tokens:copy("dashboard.manual_dot.tokens"),
  confirm:copy("dashboard.manual_dot.confirm"),
  save:copy("dashboard.manual_dot.save"),
  clear:copy("dashboard.manual_dot.clear"),
  error:copy("dashboard.manual_dot.error"),
  saved:copy("dashboard.manual_dot.saved"),
  unknown:copy("dashboard.manual_dot.unknown"),
  estimate:copy("dashboard.manual_dot.estimate"),
  combined:copy("dashboard.manual_dot.combined"),
  partial:copy("dashboard.manual_dot.partial"),
  outside:copy("dashboard.manual_dot.outside"),
  unavailable:copy("dashboard.manual_dot.unavailable"),
  rank:copy("dashboard.manual_dot.rank"),
  noShare:copy("dashboard.manual_dot.noShare"),
});
export function ManualDotEstimateEditor({enabled,record,onSave,onClear}) {
  const t=labels();
  const [from,setFrom]=useState("");const [to,setTo]=useState("");const [tokens,setTokens]=useState("");const [confirmed,setConfirmed]=useState(false);const [status,setStatus]=useState("");
  useEffect(()=>{setFrom(record?.from??"");setTo(record?.to??"");setTokens(record?String(record.tokens):"");setConfirmed(record?.excludesLocal===true);},[record]);
  if(enabled!==true)return null;
  const field="w-full min-w-0 rounded-md border border-oai-gray-300 dark:border-oai-gray-600 bg-transparent px-2 py-1.5 text-sm";
  return <section data-testid="manual-dot-editor" className="min-w-0 rounded-lg border border-oai-gray-200 dark:border-oai-gray-700 p-3 text-start">
    <h3 className="text-sm font-semibold">{t.title}</h3><p className="mt-1 text-xs opacity-75">{t.note}</p>
    <form className="mt-3 space-y-2" onSubmit={event=>{event.preventDefault();if(!confirmed){setStatus("error");return;}setStatus(onSave?.({from,to,tokens,excludesLocal:confirmed})?"saved":"error");}}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="min-w-0 text-xs">{t.from}<input required type="date" className={field} value={from} onChange={e=>{setFrom(e.target.value);setConfirmed(false);setStatus("");}}/></label>
        <label className="min-w-0 text-xs">{t.to}<input required type="date" className={field} value={to} onChange={e=>{setTo(e.target.value);setConfirmed(false);setStatus("");}}/></label>
      </div>
      <label className="block text-xs">{t.tokens}<input required type="text" inputMode="numeric" pattern="[0-9]{1,16}" className={field} value={tokens} onChange={e=>{setTokens(e.target.value);setConfirmed(false);setStatus("");}}/></label>
      <label className="flex items-start gap-2 text-xs"><input type="checkbox" required checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} className="mt-0.5 shrink-0"/>{t.confirm}</label>
      <div className="flex flex-wrap items-center gap-2"><button type="submit" className="rounded-md border border-oai-gray-300 dark:border-oai-gray-600 px-3 py-1.5 text-xs font-semibold">{t.save}</button>{record&&<button type="button" className="rounded-md px-2 py-1.5 text-xs" onClick={()=>setStatus(onClear?.()?"":"error")}>{t.clear}</button>}</div>
      {status&&<p role="status" className="text-xs break-words">{status==="saved"?t.saved:t.error}</p>}
    </form>
    <p className="mt-2 text-[10px] opacity-70">{t.noShare}</p>
  </section>;
}
export function ManualDotEstimateBadge({projection,showCombined=false,rank=null}) {
  const t=labels(), {formatTokens}=useTokenFormat();
  if(!projection||projection.kind!=="manual")return null;
  const full=projection.state==="full";
  return <section data-testid="manual-dot-estimate" className="min-w-0 text-start rounded-md border border-dashed border-violet-500/50 p-2">
    <div className="flex flex-wrap justify-between items-baseline gap-x-2"><span className="text-xs font-medium">{t.unknown}</span>{full&&<span data-testid="manual-dot-value" title={String(projection.value)} className="font-semibold tabular-nums break-all">≈{formatTokens(projection.value)}</span>}</div>
    <p className="text-[10px] opacity-80">{t.estimate}</p><p className="text-[10px] opacity-75 tabular-nums break-words">{projection.from} – {projection.to} UTC</p>
    {full? <>{Number.isSafeInteger(rank)&&rank&&<p data-testid="manual-dot-local-rank" className="text-xs">{t.rank}: #{rank}</p>}{showCombined&&projection.combined!==null&&<p data-testid="manual-dot-combined" className="mt-1 text-xs font-medium break-words">{t.combined}: ≈{formatTokens(projection.combined)}</p>}</>:<p data-testid="manual-dot-no-allocation" className="text-[10px] opacity-75">{t[projection.state]??t.unavailable}</p>}
  </section>;
}

// The normal model-row grid, with intentionally blank cost and percentage
// slots. The self-reported value is never a measured model data object.
export function ManualDotModelRow({projection,controls,gridClassName,rank}) {
  const t=labels(),{formatTokens}=useTokenFormat(),[open,setOpen]=useState(false);
  if(!controls?.enabled)return null;
  const value=projection?.state==="full"?projection.value:null;
  return <div data-testid="manual-dot-model-row">
    <button className={`${gridClassName} w-full cursor-pointer text-start`} type="button" aria-expanded={open} aria-label={t.title} onClick={()=>setOpen(v=>!v)}>
      <span className="col-start-1 row-start-1 min-w-0 text-sm text-oai-gray-700 dark:text-oai-gray-300 truncate" title={t.unknown}>{"Dot"}</span>
      <span data-testid="manual-dot-row-value" title={value===null?t.title:t.estimate+": "+String(value)} className="col-start-2 row-start-1 text-right whitespace-nowrap text-sm text-oai-gray-500 dark:text-oai-gray-400 tabular-nums">{value===null?"—":"≈"+formatTokens(value)}</span>
      <span className="col-start-4 row-start-1 text-end text-xs text-oai-gray-500 dark:text-oai-gray-400" aria-hidden="true">{open?"⌃":"⌄"}</span>
    </button>
    {open&&<div className="space-y-2 pb-2"><ManualDotEstimateBadge projection={projection} rank={rank}/><ManualDotEstimateEditor enabled={controls.enabled} record={controls.record} onSave={controls.save} onClear={controls.clear}/></div>}
  </div>;
}
export function ManualDotSummaryValue({projection}) {
  const t=labels(),{formatTokens}=useTokenFormat();
  return projection?.state==="full"&&projection.combined!=null?<p className="mt-1 text-sm tabular-nums text-oai-gray-500 dark:text-oai-gray-400" data-testid="manual-dot-overview-total" title={t.combined}>{t.combined}: ≈{formatTokens(projection.combined)}</p>:null;
}
