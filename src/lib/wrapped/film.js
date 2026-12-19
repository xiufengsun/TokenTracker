const audio = {
  ctx: null, master: null, enabled: false, timer: null, step: 0,
  chords: [
    [110.0, 164.81, 220.0, 293.66],
    [98.0, 146.83, 220.0, 246.94],
    [130.81, 196.0, 246.94, 329.63],
    [87.31, 130.81, 196.0, 261.63],
  ],
  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.0001;
    const lp = this.ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 920;
    this.master.connect(lp);
    lp.connect(this.ctx.destination);
  },
  start() {
    this.init();
    if (!this.ctx) return;
    if (this.ctx.state === "suspended") this.ctx.resume();
    this.enabled = true;
    const now = this.ctx.currentTime;
    this.master.gain.cancelScheduledValues(now);
    this.master.gain.setTargetAtTime(0.14, now, 0.7);
    if (!this.timer) {
      this.pad();
      this.timer = setInterval(() => { if (this.enabled && !document.hidden) this.pad(); }, 5000);
    }
    updateChrome();
  },
  stop() {
    this.enabled = false;
    clearInterval(this.timer);
    this.timer = null;
    if (this.ctx && this.master) {
      const now = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setTargetAtTime(0.0001, now, 0.3);
    }
    updateChrome();
  },
  toggle() { this.enabled ? this.stop() : this.start(); },
  pad() {
    if (!this.ctx || !this.enabled) return;
    const ch = this.chords[this.step++ % this.chords.length];
    const now = this.ctx.currentTime;
    ch.forEach((f, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = idx === 0 ? "sine" : "triangle";
      osc.frequency.setValueAtTime(f, now);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(idx === 0 ? 0.24 : 0.09, now + 1.6);
      g.gain.exponentialRampToValueAtTime(0.0006, now + 5.2);
      osc.connect(g); g.connect(this.master);
      osc.start(now); osc.stop(now + 5.3);
    });
  },
  chime(i) {
    if (!this.ctx || !this.enabled) return;
    const scale = [220, 261.63, 293.66, 329.63, 392, 440, 523.25];
    const f = scale[i % scale.length];
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(f, now);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.11, now + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0005, now + 1.1);
    osc.connect(g); g.connect(this.master);
    osc.start(now); osc.stop(now + 1.15);
  },
};

const $ = (selector) => document.querySelector(selector);
const { data, handle, brands } = window.__TOKENTRACKER_WRAPPED__;
const shared = data.scope === "shared";
function signalAction(action) {
  if (window.parent !== window) window.parent.postMessage({ttWrapped:action}, "*");
}
const { year, totals, monthly, daily, hourly, weekday, peakHour, longest_streak } = data;
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const pad = (n) => String(n).padStart(2, "0");
const esc = (s) => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
const play = '<svg viewBox="0 0 24 24"><path fill="currentColor" stroke="none" d="M7 4.7c0-.8.85-1.2 1.53-.8l11 7.3q1 .8 0 1.6l-11 7.3c-.68.4-1.53 0-1.53-.8z"/></svg>';
const pause = '<svg viewBox="0 0 24 24"><path stroke-width="3.2" d="M8 5v14m8-14v14"/></svg>';
let updateCalendar, light = [0,0], targetLight = [0,0];
let medal;
const stage = $("#stage");
const art = $("#art");
const menu = $("#menu");
const extras = [];
if (data.devices.length > 1) extras.push("devices");
if (data.community) extras.push("community");
const chapters = [0, 1, 2, 3, 4, 5, ...extras, 6];
const hasHours = hourly.length === 24 && peakHour != null;
const elapsed = [0, 10, 12, 10, 10, 10, ...extras.map(() => 12), 0];
const last = elapsed.length - 1;
const names=()=>["start","scale","flow","calendar","rhythm","memory",...extras,"award"]
  .map(key=>tr("nav."+key));
const hasSculpture = () => ![2,3,"devices","community"].includes(chapters[scene]);
const clockLabel = pad(peakHour)+":00";
const zone = "UTC" + (data.tz ? (data.tz>0?"+":"−")+Math.floor(Math.abs(data.tz)/60)+(data.tz%60?":"+pad(Math.abs(data.tz%60)):"") : "");
const user = handle ? "@" + esc(handle.replace(/^@/,"")) : "";
let scene = window.__TOKENTRACKER_WRAPPED__.startAtAward ? last : Math.min(last, Number(/scene=(\d+)/.exec(location.hash)?.[1] || 0));
let auto = false, time = 0, progress = 0, morph = 1;
let destination = scene, leaving = null, direction = 1;
let yaw = 0, pitch = 0, aimX = 0, aimY = 0;
let sculpture, frame, original;
let focused = false;

// Calendar dial. Each month gets an equal sector. Days occupy their actual
// fraction of that month, including February 29 when present.
function yearDial() {
  const r = 231;
  const maximum = Math.max(1,...daily);
  const peak = monthly.indexOf(Math.max(...monthly));
  const months = [], buttons = [];
  let cursor = 0;
  for(let i=0; i<12; i++){
    const degree = (i+1)*30;
    const theta = degree * Math.PI/180;
    const count = new Date(Date.UTC(year,i+1,0)).getUTCDate();
    let marks = "";
    for(let j=0; j<count; j++){
      const tokens = daily[cursor++];
      const length = 2 + 30 * Math.sqrt(tokens/maximum);
      const angle = (j+.5)/count*30-15;
      marks += `<path transform="rotate(${angle.toFixed(3)})" opacity="${tokens?1:.17}" d="M0 -${r}v-${length.toFixed(2)}"/>`;
    }
    months.push(`<g data-sector="${i}" transform="rotate(${degree})">
        <path class="arc" d="M-56 -217A224 224 0 0 1 56 -217"/>
        <g class="day-bars" style="animation-delay:${i*50}ms">${marks}</g>
      </g>`);
    const name = monthLabel(i,"long");
    buttons.push(`<button class="month" data-month="${i}" style="left:${50+46.5*Math.sin(theta)}%;top:${50-46.5*Math.cos(theta)}%" aria-label="${name} · ${pretty(monthly[i])} ${tr("unit.tokens")}">${pad(i+1)}</button>`);
  }
  const dial=$("#calendar");
  dial.innerHTML = `<svg viewBox="-300 -300 600 600" aria-hidden="true">
    <circle class="orbit" r="212"/>
    <circle class="orbit thin" r="266"/>
    <circle class="satellites" r="217"/>
    <g class="sweep"><path d="M-91 -191A212 212 0 0 1 0 -212"/><circle cx="0" cy="-212" r="2.7"/></g>
    ${months.join("")}</svg>
    ${buttons.join("")}
    <div id="month-value"></div>`;
  const output=$("#month-value");
  const sectors=dial.querySelectorAll("[data-sector]");
  const nodes=dial.querySelectorAll(".month");
  let selected = -1, held = false, pinned = -1;
  function show(i){
    if (i===selected) return;
    selected=i;
    aimAt((i+1)/12);
    nodes.forEach((n,j)=>{
      n.classList.toggle("selected",j===i);
      sectors[j].classList.toggle("selected",j===i);
    });
    const label = monthLabel(i).toLocaleUpperCase(lang);
    const value = compact(monthly[i]);
    output.innerHTML=`<span>${label}${i===peak ? " · "+tr("cover.peak") : ""}</span>
      <b>${value}</b><small>${tr("unit.tokens")}</small>`;
    if(!reduced) output.animate(
      [{opacity:.22,translate:"0 4px"},{opacity:1,translate:"0 0"}],{duration:420,easing:"ease-out"});
  }
  show(peak);
  nodes.forEach((node,i)=>{
    node.onpointerenter = ev=>{if(ev.pointerType==="mouse"){held=true;show(i);}};
    node.onpointerleave = ()=>{held=false;if(pinned!==-1)show(pinned);};
    node.onfocus = ()=>{held=true;show(i);};
    node.onblur = ()=>{held=false;};
    node.onclick = ()=>{
      pinned = pinned===i ? -1 : i;
      held=false;
      nodes.forEach((button,j)=>button.setAttribute("aria-pressed",j===pinned));
      show(i);
    };
  });
  let since=0;
  return (delta)=>{
    if (held || pinned!==-1) {since=0;return;}
    since+=delta;
    if(since>3.65) {
      since=0;
      show((selected+1)%12);
    }
  };
}

// Move each glyph through its own short numeric strip. Layout and the final
// accessible value stay fixed throughout the reveal.
function rollNumbers() {
  if(reduced) return;
  for(const node of stage.querySelectorAll(".digits, dd")) {
    const value=node.textContent;
    node.setAttribute("aria-label",value);
    const glyphs = Array.from(value,(char,i)=>{
      if(!/\d/.test(char)) return document.createTextNode(char);
      const windowEl = document.createElement("span");
      windowEl.className="digit";
      windowEl.setAttribute("aria-hidden","true");
      const strip = document.createElement("span");
      const length=5+i%4;
      strip.dataset.roll=Array.from({length:length-1},(_,j)=>(+char+11+j-length)%10).join("\n");
      strip.textContent=char;
      windowEl.appendChild(strip);
      strip.animate([{transform:"translateY(0)"},{transform:`translateY(-${100/length*(length-1)}%)`}],
        {duration:675+i*46,delay:(node.tagName==="DD"?555:140)+i*32,easing:"cubic-bezier(.16,.78,.2,1)",fill:"both"});
      return windowEl;
    });
    node.replaceChildren(...glyphs);
  }
}

function hourDial() {
  const dial = $("#dial");
  dial.innerHTML = hourly.map((tokens,h)=>
    `<span style="--hour:${h}" class="${peakHour===h?"gold":""}">
      <button data-hour="${h}" aria-label="${pad(h)}:00 · ${pretty(tokens)} ${tr("unit.tokens")}"><b>${h%3===0||h===peakHour?pad(h):""}</b></button></span>`
  ).join("")+'<div id="hour-value"></div>';
  const marks=dial.querySelectorAll("button");
  const output=$("#hour-value");
  let pinned=peakHour;
  function inspect(h) {
    aimAt(h/24);
    marks.forEach((mark,i)=>{
      mark.parentElement.classList.toggle("gold",i===h);
      mark.setAttribute("aria-pressed",i===pinned);
    });
    output.innerHTML=`<span>${pad(h)}:00</span><b>${compact(hourly[h])}</b><small>${tr("unit.tokens")}</small>`;
  }
  marks.forEach((button,h)=>{
    button.onpointerenter=e=>{if(e.pointerType==="mouse")inspect(h);};
    button.onfocus=()=>inspect(h);
    button.onpointerleave=button.onblur=()=>inspect(pinned);
    button.onclick=()=>{ pinned=h;inspect(h);if(auto)toggle(); };
  });
  inspect(pinned);
}
function aimAt(turn) {
  const angle=turn*Math.PI*2;
  targetLight=[Math.sin(angle),Math.cos(angle)];
  if(reduced) {light=targetLight;requestFrame();}
}

function chapter(key) {
  return `<div class="kicker"><span>${pad(scene+1)}</span><i></i>${tr(key)}</div>`;
}
function figureTitle(value, unit) {
  return `<h1 class="number${String(value).length>6?" long":""}"><span class="digits">${value}</span><small>${unit}</small></h1>`;
}
function metrics(entries) {
  return `<dl>${entries.map(([name,value])=>`<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}
function histogram(series, labels) {
  const max = Math.max(1,...series);
  return `<div class="chart">${series.map((tokens,i)=>`<button data-bar="${i}" aria-label="${labels[i]} · ${pretty(tokens)} ${tr("unit.tokens")}" class="${max===tokens?"peak":""}">
    <span style="height:${100*tokens/max}%;animation-delay:${i*45}ms"></span><small>${labels[i]}</small></button>`).join("")}</div>
    <div id="readout"></div>`;
}
function recordDate(index) {
  return new Date(Date.UTC(year,0,index+1)).toLocaleDateString(lang,
    {month:"long",day:"numeric",timeZone:"UTC"});
}

function buildScene() {
  const conversations = pretty(totals.conversations);
  const days = totals.active_days;
  const average = Math.round(totals.tokens / Math.max(1,days));
  const volume = compact(totals.tokens);
  const week = weekday.map((_,i)=>weekdayLabel(i,"short"));
  const stack = [countLabel(totals.sources,"tool"),countLabel(totals.models,"model")].join(" · ");
  const duration = elapsed.reduce((a,b)=>a+b,0);
  const timeLabel = `${pad(Math.floor(duration/60))}:${pad(duration%60)}`;
  const tokens = tr("unit.tokens");
  switch (chapters[scene]) {
    case 0: {
      const topTools=columns[0].filter(item=>item.key && Object.hasOwn(brands.sources,item.key)).slice(0,4);
      const marks=topTools.map(({key})=>`<span class="mark" title="${esc(label("source",key))}">${brands.sources[key]}</span>`).join("");
      const scope = shared ? "" : tr(data.scope==="account" ? "cover.account" : "cover.local");
      const scopeText = data.from && data.from!==year+"-01-01"
        ? scope+" · "+tr("cover.since",{date:esc(data.from)}) : scope;
      const rank = data.community?.rank;
      return `<div class="kicker"><span>${year}</span><i></i>${tr(shared?"guest.title":"cover.title")}</div>
        <h1 class="total${volume.length>6?" long":""}" title="${pretty(totals.tokens)} ${tokens}"><span class="digits">${volume}</span><small>${tokens}</small></h1>
        ${scopeText ? `<div class="scope-note">${scopeText}</div>` : ""}
        <div class="question">${tr("cover.question")}</div>
        ${user ? `<div class="handle">${user}</div>` : ""}
        ${metrics([[tr("cover.chats"),conversations],
                  [tr("cover.active"),days],
                  [tr("cover.streak"),longest_streak.days]])}
        <button id="stack">${marks?`<span class="marks">${marks}</span>`:""}
          <span>${stack}</span>
          <svg viewBox="0 0 24 24"><path d="m6 18 12-12M6 6h12v12"/></svg>
        </button>
        <div class="launch"><button class="primary" id="btn-enter"><span>${play}</span>${tr(shared?"guest.play":"cover.enter")}<small>${timeLabel}</small></button>
          ${shared ? `<a class="make-own" href="${homepage}wrapped" target="_blank" rel="noopener noreferrer">${tr("guest.create")}<span aria-hidden="true">↗</span></a>` : ""}
          ${rank ? `<button id="rank-link"><span>${tr("cover.rank")}</span><b>#${pretty(rank)}</b></button>` : ""}
        </div>`;
    }
    case 1: {
      const peak=Math.max(...daily);
      const lines=[];
      if(totals.conversations) {
        const perDay=days>1 && totals.conversations>=days;
        const count=perDay ? Math.round(totals.conversations/days) : totals.conversations;
        lines.push(tr(perDay?"scale.daily":"scale.chats",{chats:`<b>${countLabel(count,"conversation")}</b>`}));
      }
      if(peak && days>1) {
        lines.push(tr("scale.peak",{date:recordDate(daily.indexOf(peak)),amount:`<b>${compact(peak)}</b>`}));
      }
      return chapter("scale.title") + figureTitle(compact(average),tokens) +
        (lines.length ? `<p>${lines.join("<br>")}</p>` : "") +
        metrics([[tr("scale.total"),volume],
                 [tr("scale.average"),totals.conversations ? compact(Math.round(totals.tokens / totals.conversations)) : "∅"],
                 shared ? [tr("cover.peak"),compact(peak)] : [tr("scale.cost"),usd(totals.estimated_cost_usd)]]);
    }
    case 2:
      return `<div class="flow-heading">${chapter("nav.flow")}
        <h1>${tr("flow.title")}</h1>
        <p>${stack} · ${tr("flow.pick")}</p></div>
        <div class="flows"><div class="ports left"></div><svg id="rivers" aria-hidden="true"></svg><div class="ports right"></div></div>
        <div id="flow-detail"></div>`;
    case "devices":
    case "community":
    case 3: return "";
    case 4: {
      const best=weekday.indexOf(Math.max(...weekday));
      const qty=hasHours?hourly[peakHour]:weekday[best];
      const share=`<b>${percentage(qty / Math.max(1,totals.tokens))}</b>`;
      return chapter(hasHours?"rhythm.hour":"rhythm.week") +
        (hasHours ? figureTitle(clockLabel,shared?tr("guest.time"):zone) : `<h1 class="weekday-title">${weekdayLabel(best)}</h1>`) +
        `<p>${tr(hasHours?"rhythm.hours":"rhythm.days",{share})}</p>` + histogram(weekday,week);
    }
    case 5: {
      const line=tr(totals.cache_hit_ratio?"memory.line":"memory.none");
      const estimate=totals.cache_saved_usd>0 ? tr("memory.estimate",{savings:`<b>${usd(totals.cache_saved_usd)}</b>`}) : "";
      return chapter("memory.title") + figureTitle(percentage(totals.cache_hit_ratio,2),tr("memory.input")) +
        `<p>${line}${estimate ? "<br>"+estimate : ""}</p>` +
        metrics([[tr("memory.output"),compact(totals.output_tokens)],
                 [tr("memory.reasoning"),compact(totals.reasoning_output_tokens)]]);
    }
    case 6: {
      const award=distinction(data,lang);
      return `<div class="kicker"><span>${year}</span><i></i>${tr(shared?"award.subtitle":"end.title")}</div>
        <h1 class="award-name">${esc(award.title)}</h1>
        ${user ? `<div class="handle">${user}</div>` : ""}
        ${metrics(awardStats(data).slice(0,3))}
        <div class="actions">
          <button id="award-png">${tr("share.badge")}</button>
          <button id="award-link" hidden>${tr("link.menu")}</button>
          <button id="clean">${tr("share.clean")}</button>
        </div>
        <aside class="invitation about-links">${productLinks("tokentracker.cc")}</aside>`;
    }
  }
}

const homepage = "https://www.tokentracker.cc/";
const repository = "https://github.com/xiufengsun/TokenTracker";
function productLinks(homeLabel=tr("about.start")) {
  const link=(url,label,title)=>`<a href="${url}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" title="${title}">
    ${label}<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13 13 3M4 3h9v9"/></svg></a>`;
  const first=shared ? link(homepage+"wrapped",tr("guest.create"),tr("guest.create")) : link(homepage,homeLabel,tr("about.home"));
  return first + link(repository,"GitHub",tr("about.source"));
}
function openAbout() {
  setMenu(false);
  if(auto) toggle();
  const about=$("#about");
  $("#about-title").textContent=tr("about.title");
  $("#about-privacy").textContent=tr("about.privacy");
  $("#about-keep").textContent=tr("about.keep");
  about.querySelector(".about-links").innerHTML=productLinks();
  about.showModal();
}

// Only the signed-in dashboard installs these actions. A status check never publishes.
let openLinkModal = null;
let linkPending = false;
function installLinkDialog() {
  if (shared) return;
  const dialog=$("#link-dialog"), field=$("#link-url"), notice=$("#link-notice");
  const status=$("#link-status");
  const buttons=dialog.querySelectorAll(".link-actions button");
  const preview=$("#link-preview"), quick=$("#btn-quick-link");
  const shareErrorCodes = /^(unsupported_share_host|wrapped_account_changed|wrapped_share_unavailable|invalid_share_id|revoke_failed)$/;
  let returnFocusEl = null;
  function setPending(active, shortcut=false) {
    linkPending=active;
    if (!quick) return;
    if (shortcut && active) {
      quick.disabled=true;
      quick.setAttribute("aria-busy","true");
    } else if (!active) {
      quick.disabled=false;
      quick.removeAttribute("aria-busy");
    }
  }
  function errorSuffix(err) {
    if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) return ` (HTTP ${err.status})`;
    if (shareErrorCodes.test(err?.message || "")) return ` (${err.message})`;
    return "";
  }
  function show(actions,message="") {
    const confirming=actions.includes("confirm");
    field.hidden=!actions.includes("copy");
    preview.hidden=field.hidden;
    if (field.hidden) preview.removeAttribute("href");
    else preview.href=field.value;
    notice.textContent=tr(confirming?"link.confirmation":"link.notice");
    status.textContent=message;
    for (const button of buttons) {
      const action=button.id.slice(5);
      button.hidden=!actions.includes(action);
      button.textContent=tr("link."+action);
    }
  }
  function ready(message) {
    show(field.value ? ["copy","update","revoke"] : ["create"],message);
  }
  async function copyLink(url, shortcut=false) {
    try {
      await navigator.clipboard.writeText(url);
      signalAction("share_copy");
      if(shortcut) toast(tr("share.copied"));
      else status.textContent=tr("share.copied");
    } catch {
      if (!dialog.open) dialog.showModal();
      field.focus();
      field.select();
      status.textContent=tr("link.manual");
    }
  }
  async function request(action, shortcut=false) {
    if(linkPending) return;
    setPending(true, shortcut);
    show([],tr("link.wait"));
    try {
      const updating=action==="publish" && Boolean(field.value);
      const url=await window.wrappedLinks[action]();
      if(action==="publish") signalAction(updating?"share_update":"share_create");
      if(action==="revoke") signalAction("share_revoke");
      field.value=action==="revoke" ? "" : url || "";
      ready(action==="publish" ? tr("link.ready") : action==="revoke" ? tr("link.revoked") : "");
      if(shortcut && !url) {
        dialog.showModal();
        $("#link-create").focus();
      }
      if(shortcut && url) await copyLink(url,true);
      else if(action==="publish" && !updating) {
        if(dialog.open) await copyLink(url,false);
        else toast(tr("link.ready"));
      }
    } catch (err) {
      // A failed response does not imply that the mutation failed. Read back first.
      show(["retry"],tr("link.error")+errorSuffix(err));
      if(shortcut && !dialog.open) dialog.showModal();
      $("#link-retry").focus();
    } finally {
      setPending(false, shortcut);
    }
  }
  function openLinks(shortcut, opener=null) {
    if(!window.wrappedLinks || linkPending) return;
    returnFocusEl = opener || null;
    if(auto) toggle();
    setMenu(false);
    $("#link-title").textContent=tr("link.menu");
    $("#link-close").setAttribute("aria-label",tr("about.close"));
    field.setAttribute("aria-label",tr("link.menu"));
    preview.textContent=tr("link.preview");
    if(!shortcut) dialog.showModal();
    request("status",shortcut);
  }
  openLinkModal = openLinks;
  quick.onclick=()=>openLinks(true, quick);
  $("#btn-public-link").onclick=()=>openLinks(false, $("#btn-share"));
  $("#link-create").onclick=$("#link-update").onclick=()=>request("publish");
  $("#link-revoke").onclick=()=>{
    show(["cancel","confirm"]);
    $("#link-cancel").focus();
  };
  $("#link-cancel").onclick=()=>{ready();$("#link-copy").focus();};
  $("#link-confirm").onclick=()=>request("revoke");
  $("#link-retry").onclick=()=>request("status");
  field.onclick=()=>field.select();
  field.addEventListener("copy",()=>signalAction("share_copy"));
  $("#link-copy").onclick=()=>copyLink(field.value);
  $("#link-close").onclick=()=>{if(!linkPending) dialog.close();};
  dialog.addEventListener("cancel",event=>{if(linkPending) event.preventDefault();});
  dialog.onclose=()=>{
    const target = returnFocusEl?.isConnected ? returnFocusEl : $("#btn-share");
    returnFocusEl = null;
    target?.focus();
  };
}

// The SVG spans exactly the gap between the label columns. Endpoints are
// measured from the laid-out ports, never from the orbiting sculpture.
const tools = {claude:"Claude Code",codex:"Codex",cursor:"Cursor",antigravity:"Antigravity",kimi:"Kimi",opencode:"OpenCode",gemini:"Gemini",grok:"Grok",xai:"xAI"};
function label(type, key) {
  if (!key) return tr(type==="source"?"flow.tools":"flow.models");
  if (type==="source") return Object.hasOwn(tools,key) ? tools[key] : key;
  return key.replace(/^claude-(\w+)-(\d+)-(\d+)$/i,(_,family,a,b)=>family[0].toUpperCase()+family.slice(1)+" "+a+"."+b)
            .replace(/^gpt-/i,"GPT-").replace(/^grok-/i,"Grok ").replace(/-astra$/," Astra");
}
function endpoints(type) {
  const map = new Map();
  for (const f of data.flows) map.set(f[type], (map.get(f[type])||0)+f.tokens);
  return Array.from(map, ([key,tokens])=>({key,tokens})).sort((a,b)=>!a.key?1:!b.key?-1:b.tokens-a.tokens);
}
const columns = [endpoints("source"), endpoints("model")];
let locked = null;
function highlight(node) {
  const selected = node || locked;
  focused = !!selected;
  if (!focused && auto) requestFrame();
  const id = selected?.dataset.id;
  const active = new Set();
  const connected = new Map();
  for (const edge of document.querySelectorAll("#rivers g")) {
    const match = !id || [edge.dataset.left,edge.dataset.right].includes(id);
    edge.classList.toggle("dim", !match);
    if (match) {
      active.add(edge.dataset.left);
      active.add(edge.dataset.right);
      const other = id === edge.dataset.left ? edge.dataset.right : edge.dataset.left;
      connected.set(other, (connected.get(other)||0)+Number(edge.dataset.tokens));
    }
  }
  for (const port of document.querySelectorAll(".port")) {
    port.classList.toggle("dim",!!id && !active.has(port.dataset.id));
    port.classList.toggle("traced",port===selected);
    port.setAttribute("aria-pressed",port===locked);
    const value = port.querySelector("small");
    const tokens = connected.get(port.dataset.id);
    if (!value.dataset.full) value.dataset.full = value.textContent;
    value.textContent = id && tokens ? compact(tokens)+" "+tr("unit.tokens") : value.dataset.full;
  }
  $("#flow-detail").textContent = selected?.title || `${tr("flow.total")}   ${pretty(totals.tokens)} ${tr("unit.tokens")}`;
}
function buildFlow() {
  locked = null;
  ["source","model"].forEach((type,side)=>{
    const icons = side?brands.models:brands.sources;
    const rail = $(side?".right":".left");
    rail.innerHTML = columns[side].map(({key,tokens},i)=>{
      const mark = key && Object.hasOwn(icons,key) ? icons[key] : '<svg viewBox="0 0 20 20"><path d="M2 10h3m3 0h3m3 0h3" stroke="currentColor" stroke-width="2"/></svg>';
      const share = tokens/Math.max(1,totals.tokens);
      return `<button data-id="${side}-${i}" class="port" title="${esc(key||label(type,key))} · ${pretty(tokens)} ${tr("unit.tokens")}">
       <span class="emblem">${mark}</span><span class="port-text"><strong>${esc(label(type,key))}</strong>
       <small>${compact(tokens)} · ${share<.001?"&lt;"+percentage(.001):percentage(share)}</small></span><i></i></button>`;
    }).join("");
    rail.querySelectorAll(".port").forEach((node)=>{
      node.onpointerenter=(ev)=>{ if(ev.pointerType==="mouse") highlight(node); };
      node.onpointerleave=()=>highlight(null);
      node.onfocus=()=>highlight(node);
      node.onblur=()=>highlight(null);
      node.onclick=()=>{locked=locked===node?null:node; highlight(null);};
    });
  });
}
function drawFlow() {
  const svg = $("#rivers");
  if (!svg) return;
  const {top,width:w} = svg.getBoundingClientRect();
  const paths = data.flows.map((edge,i)=>{
    const points = columns.map((col,side)=>{
      const idx = col.findIndex(node=>node.key===edge[side?"model":"source"]);
      const id = side+"-"+idx;
      const r = $('[data-id="'+id+'"] i').getBoundingClientRect();
      return {id,y:r.top+r.height/2-top};
    });
    const [a,b] = points;
    const size = Math.sqrt(edge.tokens/Math.max(1,totals.tokens));
    const weight = (w>300?54:24)*size;
    const d = (spread)=>`M0 ${a.y} C${w*.43} ${a.y+spread},${w*.57} ${b.y+spread},${w} ${b.y}`;
    const paths = Array.from({length:Math.ceil(2+size*28)},(_,n)=>{
      const spread = Math.sin(n*5.83)*weight;
      const path = d(spread);
      const base = `<path d="${path}" opacity=".${n%3+2}" stroke-width=".85"/>`;
      if(n%3) return base;
      return base + `<path class="current" d="${path}" pathLength="100" style="animation-delay:-${n*.27+i*.4}s"/>`;
    }).join("");
    return `<g data-tokens="${edge.tokens}" data-left="${a.id}" data-right="${b.id}" stroke="url(#strand)">
      ${paths}<path d="${d(0)}" class="trail" pathLength="100" stroke-width="1.6" style="animation-delay:-${i*.43}s"/></g>`;
  });
  svg.innerHTML = `<defs><linearGradient id="strand" gradientUnits="userSpaceOnUse" x1="0" x2="${w}">
    <stop stop-color="#e4ba83"/><stop offset=".5" stop-color="#ece9d9"/><stop offset="1" stop-color="#94c6fb"/>
    </linearGradient></defs>${paths.join("")}`;
  highlight(null);
}

function showHistogram() {
  const cells=stage.querySelectorAll("[data-bar]");
  const labels=weekday.map((_,i)=>weekdayLabel(i));
  const read = i=>{
    cells.forEach((cell,index)=>cell.classList.toggle("peak",i===index));
    $("#readout").textContent = labels[i]+"   /   "+pretty(weekday[i])+" "+tr("unit.tokens");
  };
  read(weekday.indexOf(Math.max(...weekday)));
  cells.forEach((el,i)=>{ el.onpointerenter=el.onfocus=el.onclick=()=>read(i); });
}
function updateChrome() {
  const sound=$("#btn-audio");
  sound.setAttribute("aria-pressed",audio.enabled);
  const label=(el,text)=>{el.title=text;el.setAttribute("aria-label",text);};
  for (const button of [$("#btn-auto"),$("#touch-auto")]) {
    button.innerHTML=auto?pause:play;
    label(button,tr(auto?"nav.pause":"nav.play"));
  }
  $("#btn-prev").disabled=scene===0;
  $("#swipe-hint").hidden=scene===last;

  $("#btn-lang").value=lang;
  $(".language span").textContent=({en:"EN","zh-CN":"简","zh-TW":"繁",ja:"日",ko:"한",de:"DE",fr:"FR"})[lang];
  for (const [sel,key] of [
    ["#btn-audio",audio.enabled?"nav.mute":"nav.unmute"],["#btn-lang","nav.language"],
    ["#btn-prev","nav.prev"],["#btn-next",scene===last?"nav.replay":"nav.next"],
    ["#btn-quick-link","link.copy"],["#btn-share","share.menu"],["#years","nav.year"],["#swipe-hint","nav.swipe"],
    ["#app-back","nav.back"],["#brand","about.more"],["#about-close","about.close"],
  ]) label($(sel),tr(key));
  $("#rail").setAttribute("aria-label",tr("nav.chapters"));
  $("#btn-cmd").hidden=data.scope!=="local";
  $("#privacy").hidden=shared;
  for (const [sel,key] of [
    ["#btn-public-link","link.menu"],["#btn-sign-in-to-share","link.login"],
    ["#btn-quick-link span","link.copy"],["#btn-share span","share.menu"],["#btn-award","share.award"],["#btn-png","share.png"],
    ["#btn-html","share.html"],["#btn-copy","share.caption"],["#btn-cmd","share.cmd"],
    ["#app-awards","nav.shelf"],["#btn-about","about.more"],["#privacy","share.privacy"],
  ]) $(sel).textContent=tr(key);
}

// The captions come into focus independently of the moving canvas. Preserve
// the final layout while animating so measured flow endpoints never move.
function revealChapter() {
  if (reduced) return;
  const reveal=(el, delay, blur=9, dy=10, duration=680)=>{
    el.animate([
      {opacity:0,filter:`blur(${blur}px)`,translate:`0 ${direction*dy}px`},
      {opacity:.8,filter:"blur(1.6px)",translate:`0 ${direction*2}px`,offset:.64},
      {opacity:1,filter:"blur(0)",translate:"0 0"},
    ],{duration,delay,fill:"backwards",easing:"cubic-bezier(.22,.68,.16,1)"});
  };
  const cue=(selector,start,step=0,blur,dy)=>{
    stage.querySelectorAll(selector).forEach((el,i)=>reveal(el,start+i*step,blur,dy));
  };
  cue(".kicker",0,0,6,6);
  cue(".number,.total,.cst-rank",100,0,12,14);
  for(const heading of stage.querySelectorAll(".award-name,.flow-heading h1")){
    const value=heading.textContent;
    heading.setAttribute("aria-label",value);
    const words=isEastAsian()?Array.from(value):value.split(/(\s+)/);
    let index=0;
    heading.replaceChildren(...words.map(word=>{
      if(!word.trim()) return document.createTextNode(word);
      const span=document.createElement("span");
      span.className="letter";
      span.textContent=word;
      span.setAttribute("aria-hidden","true");
      reveal(span,90+index++*48,13,12,770);
      return span;
    }));
  }
  // Preserve embedded emphasis, punctuation and intentional line breaks.
  for(const paragraph of stage.querySelectorAll("p,.verse,.question")){
    const lines=[document.createElement("span")];
    for(const node of Array.from(paragraph.childNodes)){
      if(node.nodeName==="BR") lines.push(document.createElement("span"));
      else lines.at(-1).appendChild(node);
    }
    paragraph.replaceChildren(...lines);
    lines.forEach((line,i)=>{
      line.className="line";
      reveal(line,330+i*160,8,9,760);
    });
  }
  cue(".scope-note,.handle,.weekday-title",250,85,6,6);
  cue("dl>div,.run",570,80,6,8);
  cue("#stack,.primary,#rank-link,.make-own,.actions button",800,75,5,6);
  cue(".invitation",960,0,5,5);
  cue(".port-text",480,36,6,0);
  cue(".chart small",460,45,5,5);
  cue("#flow-detail,#readout,.moon-readout",850,0,5,0);
  reveal($("figcaption"),460,5,0);
  reveal($("#index span"),30,5,3,450);
}


function render() {
  focused=false;
  document.documentElement.lang=lang;
  $("#exhibit").dataset.scene=String(chapters[scene]);
  stage.innerHTML=buildScene();
  if(typeof chapters[scene]==="string"){
    buildConstellation({host:stage,data,lang,reduced,kind:chapters[scene],brands,index:scene+1});
  }
  targetLight=[0,0];
  if(reduced) light=targetLight;
  $("#calendar").replaceChildren();
  updateCalendar = null;
  if (scene===0) {
    $("#btn-enter").onclick=toggle;
    const rankLink=$("#rank-link");
    if(rankLink)rankLink.onclick=()=>navigate(chapters.indexOf("community"));
    $("#stack").onclick=()=>navigate(2);
    updateCalendar=yearDial();
  }
  if (scene===3) {
    buildYearGrid({host:stage,data,lang,reduced});
    const months=$(".moons");
    const hold=()=>{if(auto) toggle();};
    months.addEventListener("click",hold);
    months.addEventListener("keydown",hold);
  }
  rollNumbers();
  if (scene===2) buildFlow();
  if (scene===last) {
    getMedal();
    $("#award-png").onclick=saveAward;
    const awardLink=$("#award-link");
    if (awardLink) {
      awardLink.hidden=shared || !window.wrappedLinks;
      awardLink.onclick=()=>openLinkModal?.(false, awardLink);
    }
    $("#clean").title=tr("share.exit");
    $("#clean").onclick=(event)=>{
      event.stopPropagation();
      $("#exhibit").classList.add("clean");
      $("#toast").classList.remove("shown");
      repaint();
    };
  }
  $("#dial").replaceChildren();
  if(scene===4 && hasHours) hourDial();
  const labelKey = ["fig.months","fig.year",null,null,hasHours?"fig.hours":"fig.days","fig.cache"][chapters[scene]];
  const figureLabel = labelKey ? tr(labelKey) : "";
  $("figcaption").innerHTML=`<i>${tr("fig.label")} ${pad(scene+1)}</i><span>${figureLabel}</span>`;
  art.setAttribute("aria-label",figureLabel);
  if (scene===4) showHistogram();
  $("#index").innerHTML=`<b>${pad(scene+1)}</b> / ${pad(last+1)} <span>${names()[scene]}</span>`;
  $("#rail").innerHTML=names().map((name,i)=>
    `<button class="${i<scene?"past":i===scene?"here":""}" data-j="${i}" aria-label="${name}" aria-current="${i===scene?"step":"false"}" title="${name}"><i></i></button>`
  ).join("");
  $("#rail").querySelectorAll("button").forEach((el,i)=>el.onclick=()=>navigate(i));
  updateChrome();
  repaint();
  revealChapter();
}

function navigate(next, playOn=false) {
  $("#exhibit").classList.remove("clean");
  destination=Math.max(0,Math.min(last,next));
  auto=playOn && destination!==last;
  if(leaving) return;
  if (reduced || scene===destination) return enterChapter();
  direction=destination>scene ? 1 : -1;
  leaving=stage.animate([
    {opacity:1,filter:"blur(0)",translate:"0 0"},
    {opacity:0,filter:"blur(5px)",translate:`0 ${-direction*7}px`},
  ],{duration:165,easing:"ease-in",fill:"forwards"});
  leaving.onfinish=enterChapter;
  requestFrame();
}
function enterChapter() {
  leaving?.cancel();
  leaving=null;
  const next=destination;
  if(next===last && scene!==last) signalAction("complete");
  if (scene!==next) {
    morph=reduced || !hasSculpture() || [2,3].includes(next) ? 1 : 0;
    audio.chime(next);
  }
  scene=next;
  focused=false;
  aimX=aimY=0;
  progress=0;
  if(hasSculpture()) sculpture.setScene(chapters[scene]);
  render();
}
function toggle() {
  if(leaving) return;
  if (!scene || scene===last) return navigate(1,true);
  auto=!auto;
  if(auto && scene===2) {locked=null;highlight(null);}
  updateChrome();
  requestFrame();
}
function setMenu(open) {
  menu.hidden=!open;
  $("#btn-share").setAttribute("aria-expanded",open);
  if (open && auto) toggle();
}
let toastTimer;
function toast(message) {
  const node=$("#toast");
  node.textContent=message;
  node.classList.add("shown");
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>node.classList.remove("shown"),2600);
}
function download(blob, ext, prefix="wrapped") {
  const a = document.createElement("a");
  a.download="tokentracker-"+prefix+"-"+year+"."+ext;
  a.href = URL.createObjectURL(blob);
  document.body.appendChild(a);
  a.click();
  signalAction(ext==="html"?"html":prefix==="award"?"badge":"poster");
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(a.href),10000);
  setMenu(false);
}
function getMedal() {
  if (!medal) medal=createMedal($("#medal"),data,brands.bolt);
  return medal;
}
async function saveAward() {
  try {
    await getMedal().ready;
    const blob=await makeAwardPoster({data,lang,handle,bolt:brands.bolt,paint:getMedal().paint,...distinction(data,lang)});
    download(blob,"png","award");
    toast(tr("share.badge_ready"));
  } catch { toast(tr("share.failed")); }
}
async function poster() {
  try {
    const blob=await makePoster({data, lang, handle, bolt:brands.bolt, paint:sculpture.paint});
    repaint();
    download(blob,"png");
    toast(tr("share.poster_ready")+" · 1200 × 1500");
  } catch { toast(tr("share.failed")); }
}
function saveHtml() {
  // Start with the pristine document. No transient SVG paths, dashboard year
  // options, open menu or playback state can leak into the shared version.
  const copy=original.cloneNode(true);
  copy.lang=document.documentElement.lang;
  copy.querySelector("script").textContent=copy.querySelector("script").textContent
     .replace(/,"lang":"[a-zA-Z-]+","handle":/,',"lang":"'+lang+'","handle":');
  copy.querySelector("script").textContent=copy.querySelector("script").textContent.replace(/,"startAtAward":true}/,',"startAtAward":false}');
  download(new Blob(["<!DOCTYPE html>\n",copy.outerHTML],{type:"text/html;charset=utf-8"}),"html");
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(tr("share.copied"));
  } catch {
    // The public viewer intentionally disallows browser prompts. Keep the
    // caption selectable even in a sandbox or with clipboard access denied.
    const dialog=document.createElement("dialog");
    dialog.setAttribute("aria-label",tr("share.text"));
    const field=document.createElement("textarea");
    field.readOnly=true;
    field.setAttribute("aria-label",tr("share.text"));
    field.value=text;
    const close=document.createElement("button");
    close.textContent=tr("about.close");
    close.onclick=()=>dialog.close();
    dialog.onclose=()=>{dialog.remove();$("#btn-share").focus();};
    dialog.append(field,close);
    document.body.appendChild(dialog);
    dialog.showModal();
    field.select();
  }
  setMenu(false);
}
function caption() {
  const achievement=distinction(data,lang).title;
  const stats=[
    countLabel(totals.active_days,"active day"),
    totals.conversations && countLabel(totals.conversations,"conversation"),
    `${compact(totals.tokens)} ${tr("unit.tokens")}`,
    longest_streak.days>1 && tr("share.streak",{days:countLabel(longest_streak.days,"day")}),
    data.community?.rank && `${tr("cover.rank")} #${pretty(data.community.rank)}`,
  ].filter(Boolean).join(" · ");
  const title=shared ? [year,tr("award.edition"),achievement].join(" · ") : tr("share.my_badge",{year,title:achievement});
  return copy([title,stats,"",
    tr("about.title"),"TokenTracker · "+tr("about.short"),homepage,repository].join("\n"));
}

function requestFrame() {
  if (!frame && !document.hidden) frame=requestAnimationFrame(animate);
}
function paint() {
  const still = reduced || scene===4;
  if (scene===last) medal.draw(time,yaw,pitch);
  if (hasSculpture()) sculpture.draw(time,morph,still?0:yaw+.095*Math.sin(time*.23),still?0:pitch+.07*Math.sin(time*.24),light);
  if (progress && !focused && auto) $("#rail .here").style.setProperty("--fill",100*progress+"%");
}
function repaint() {
  // Long word marks (notably German) should stay on one line on small screens.
  const title=stage.querySelector(".award-name");
  if (title) {
    title.style.removeProperty("font-size");
    if (title.clientWidth && title.scrollWidth > title.clientWidth) {
      const size=parseFloat(getComputedStyle(title).fontSize);
      title.style.fontSize=Math.floor(size*title.clientWidth/title.scrollWidth)+"px";
    }
  }
  sculpture.resize();
  drawFlow();
  paint();
  requestFrame();
}
let lastTime=0;
function animate(now) {
  frame=null;
  const delta=lastTime?(now-lastTime)/1000:0;
  lastTime=now;
  if (auto && !leaving && !focused && elapsed[scene]) {
    progress+=delta/elapsed[scene];
    if (progress>=1-(reduced?0:.165/elapsed[scene])) return navigate(scene+1,true);
  }
  if (!reduced) {
    if (updateCalendar) updateCalendar(delta);
    time+=Math.min(.12,delta);
    for (let i=0;i<2;i++) light[i]+=(targetLight[i]-light[i])*(1-Math.exp(-delta*5));
    morph=Math.min(1,morph+delta/1.35);
    yaw+=(aimX-yaw)*(1-Math.exp(-delta*5));
    pitch+=(aimY-pitch)*(1-Math.exp(-delta*5));
  }
  paint();
  if ((!reduced && hasSculpture() && (sculpture.animated || updateCalendar || scene===last)) || (auto && !focused)) requestFrame();
  else lastTime=0;
}

document.addEventListener("DOMContentLoaded",()=>{
  document.addEventListener("click",event=>{
    const link=event.target.closest("a");
    if(link?.href===repository) signalAction("github_click");
    if(shared && link?.href===homepage+"wrapped") signalAction("create_click");
  });
  original=document.documentElement.cloneNode(true);
  sculpture=createSculpture($("#sculpture"),data);
  if(hasSculpture()) sculpture.setScene(chapters[scene]);
  render();
  $("#btn-audio").onclick=()=>audio.toggle();
  $("#btn-auto").onclick=toggle;
  $("#btn-lang").onchange=event=>{
    const next=event.target.value;
    if(!locales.includes(next) || next===lang) return;
    lang=next;
    setMenu(false);
    render();
  };
  $("#touch-auto").onclick=toggle;
  installLinkDialog();
  $("#swipe-hint").onclick=()=>navigate(destination+1);
  $("#brand").onclick=$("#btn-about").onclick=openAbout;
  $("#about-close").onclick=()=>$("#about").close();
  $("#about").onclick=$("#link-dialog").onclick=event=>{
    if(event.target!==event.currentTarget) return;
    if(event.currentTarget.id==="link-dialog" && linkPending) return;
    const {top,bottom,left,right}=event.currentTarget.getBoundingClientRect();
    if(event.clientX<left || event.clientX>right || event.clientY<top || event.clientY>bottom) event.currentTarget.close();
  };
  $("#btn-prev").onclick=()=>navigate(destination-1);
  $("#btn-next").onclick=()=>navigate(destination===last?0:destination+1);
  $("#btn-share").onclick=()=>setMenu(menu.hidden);
  $("#btn-png").onclick=poster;
  $("#btn-award").onclick=saveAward;
  $("#btn-html").onclick=saveHtml;
  $("#btn-copy").onclick=caption;
  $("#btn-cmd").onclick=()=>copy("npx tokentracker-cli wrapped --html "+(data.scope==="account"?"--account":"--local"));
  document.addEventListener("click",e=>{
    if(!e.target.closest("#menu,#btn-share")) setMenu(false);
    if($("#exhibit").classList.contains("clean")) {
      $("#exhibit").classList.remove("clean");
      repaint();
    }
  });
  window.addEventListener("resize",repaint);
  document.addEventListener("visibilitychange",()=>{
    lastTime=0;
    if (document.hidden) {
      cancelAnimationFrame(frame);frame=null;
      if (audio.enabled) audio.ctx.suspend();
    } else {
      if (audio.enabled) audio.ctx.resume();
      repaint();
    }
  });
  window.addEventListener("keydown",e=>{
    if (e.defaultPrevented || $("dialog[open]")) return;
    if (e.key==="Escape") {
      if ($("#exhibit").classList.contains("clean")) { $("#exhibit").classList.remove("clean");repaint();return; }
      if (!menu.hidden) {setMenu(false);$("#btn-share").focus();}
      else if(scene===2){locked=null;highlight(null);}
      return;
    }
    if (e.target.matches("select,input") || e.metaKey || e.ctrlKey || e.altKey || !menu.hidden) return;
    if (["ArrowRight","PageDown"].includes(e.key)) navigate(destination+1);
    else if (["ArrowLeft","PageUp"].includes(e.key)) navigate(destination-1);
    else if (e.key===" " && !e.target.closest("button")) toggle();
    else if (e.key.toLowerCase()==="m") audio.toggle();
    else return;
    e.preventDefault();
  });
  let wheelLock=0;
  window.addEventListener("wheel",e=>{
    const now=performance.now();
    if (scene===3 && stage.scrollHeight>stage.clientHeight+1) return;
    if ($("dialog[open]") || !menu.hidden || document.documentElement.scrollHeight>innerHeight+1 || Math.abs(e.deltaY)<25 || now-wheelLock<800) return;
    wheelLock=now;
    navigate(scene+Math.sign(e.deltaY));
  },{passive:true});
  let touch;
  const main=$("main");
  main.addEventListener("touchstart",event=>{
    touch=event.touches.length===1 && menu.hidden ? event.touches[0] : null;
  },{passive:true});
  main.addEventListener("touchcancel",()=>{touch=null;},{passive:true});
  main.addEventListener("touchend",event=>{
    const start=touch;
    touch=null;
    if(!start || !menu.hidden || event.touches.length || window.visualViewport?.scale>1) return;
    const end=event.changedTouches[0];
    const dx=start.clientX-end.clientX, dy=start.clientY-end.clientY;
    const vertical=Math.abs(dy)>Math.abs(dx);
    const distance=vertical?dy:dx;
    if(Math.abs(distance)<48 || Math.abs(distance)<1.3*Math.abs(vertical?dx:dy)) return;
    if(vertical && document.documentElement.scrollHeight>innerHeight+1) return;
    // Treat a swipe starting on a calendar cell as navigation, never as a tap.
    if(event.cancelable) event.preventDefault();
    const direction=vertical && destination===0 ? 1 : Math.sign(distance);
    navigate(destination+direction);
  },{passive:false});

  art.onpointermove=e=>{
    if(e.pointerType==="touch" || reduced) return;
    const rect=art.getBoundingClientRect();
    aimX=((e.clientX-rect.left)/rect.width-.5)*(e.buttons?1.3:.46);
    aimY=((e.clientY-rect.top)/rect.height-.5)*(e.buttons ? .9 : .36);
  };
  art.onpointerleave=()=>{aimX=aimY=0;};
});
