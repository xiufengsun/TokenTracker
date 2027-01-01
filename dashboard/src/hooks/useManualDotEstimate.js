import { useEffect,useState,useCallback } from "react";
import { MANUAL_DOT_KEY,makeManualDotEstimate,readManualDotEstimate,writeManualDotEstimate,clearManualDotEstimate } from "../lib/manual-dot-estimate";
function storage(){try{return window.localStorage;}catch{return null;}}
export function useManualDotEstimate(enabled) {
  const [record,setRecord]=useState(null);
  useEffect(()=>{
    if(enabled!==true){setRecord(null);return;}
    const refresh=()=>setRecord(readManualDotEstimate(storage()));
    refresh();
    const event=e=>{if(e.key===MANUAL_DOT_KEY||e.key===null)refresh();};
    window.addEventListener("storage",event);return ()=>window.removeEventListener("storage",event);
  },[enabled]);
  const save=useCallback(input=>{
    if(enabled!==true)return false;
    const next=makeManualDotEstimate(input);
    if(!next||!writeManualDotEstimate(storage(),next))return false;
    setRecord(next);return true;
  },[enabled]);
  const clear=useCallback(()=>{
    if(enabled!==true||!clearManualDotEstimate(storage()))return false;
    setRecord(null);return true;
  },[enabled]);
  return {record:enabled===true?record:null,save,clear};
}
