// Two account-only plates. Rankings describe the public all-time snapshot,
// while devices refer to the selected year's deduplicated account report.
function buildConstellation({ host, data, lang, reduced, kind, brands, index }) {
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const pad = n => String(n).padStart(2, "0");
  const unitName = tr("unit.tokens");
  const escape = value => String(value).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const heading = text => `<div class="kicker"><span>${pad(index)}</span><i></i>${text}</div>`;
  const motion = reduced ? "" : " cst-motion";
  const names = {
    claude:"Claude Code", codex:"Codex", cursor:"Cursor", gemini:"Gemini", kimi:"Kimi",
    antigravity:"Antigravity", opencode:"OpenCode", "trae-cn":"TRAE CN", trae:"TRAE",
    codebuddy:"CodeBuddy", copilot:"Copilot", grok:"Grok", deepseek:"DeepSeek", qwen:"Qwen", zcode:"ZCode",
    capy:"Capy",
  };
  const sourceName = id => Object.hasOwn(names,id) ? names[id] : escape(id);
  const mark = source => brands?.sources && Object.hasOwn(brands.sources,source)
    ? `<span aria-hidden="true" class="cst-icon">${brands.sources[source]}</span>` : "";

  // Paint high-frequency detail once. Only the transparent plates rotate.
  // This stays visible without WebGL and never leaves a RAF after a page turn.
  function illuminate(canvas, orbitCount, active) {
    const ctx = canvas.getContext("2d");
    const pi = Math.PI, tau = 2*pi;
    const { sin, cos, pow } = Math;
    let seed = 37;
    const rnd = () => (seed = (Math.imul(seed,1664525)+1013904223)>>>0) / 4294967296;
    const ice = "#8ccaff", gold = "#ffd999";
    ctx.save();
    ctx.clearRect(0,0,1000,1000);
    ctx.translate(500,500);
    ctx.globalCompositeOperation = "lighter";
    function glow(x,y,r,color,alpha) {
      const halo=ctx.createRadialGradient(x,y,0,x,y,r);
      halo.addColorStop(0,color);
      halo.addColorStop(.24,color+"56");
      halo.addColorStop(1,color+"00");
      ctx.fillStyle=halo;
      ctx.globalAlpha=alpha;
      ctx.fillRect(x-r,y-r,2*r,2*r);
    }
    function star(x,y,r,alpha,color) {
      ctx.globalAlpha=alpha;
      ctx.fillStyle=color;
      ctx.fillRect(x-r/2,y-r/2,r,r);
    }
    function flare(x,y,r,color) {
      glow(x,y,r,color,.6);
      glow(x,y,r*.25,color,.78);
      star(x,y,r*.09,1,"#fff9e7");
      for (let j=0;j<25;j++){
        const u=(j-12)/12;
        const brightness=.52*pow(1-Math.abs(u),2);
        star(x+r*.74*u,y,r*.025,brightness,color);
        star(x,y+r*.38*u,r*.025,brightness,color);
      }
    }
    glow(0,0,490,ice,.09);
    for(let i=0;i<2600;i++) {
      const a=tau*rnd(),r=180+310*rnd();
      star(r*cos(a),r*sin(a),.8+1.8*rnd(),rnd()*.45*(1-r/510),ice);
    }
    if (orbitCount) {
      // The selected orbit is distinguished by focus and hue, not a percentage.
      for(let k=0;k<orbitCount;k++){
        const bright=k===active;
        const tilt=k*pi/orbitCount+.48;
        const axis=216+21*k;
        const color=bright?gold:ice;
        ctx.save();ctx.rotate(tilt);
        for(let j=0;j<50;j++){
          const w=(j-25)*.92;
          ctx.strokeStyle=color;
          ctx.globalAlpha=(bright ? .24:.115)*(.4+.6*rnd());
          ctx.lineWidth=j===25?2:.68;
          ctx.beginPath();
          for(let m=0;m<=360;m++) {
            const a=tau*m/360;
            const x=(410+w*sin(a*2+k))*cos(a);
            const y=(axis+w*cos(a*2+k))*sin(a);
            ctx.lineTo(x,y);
          }
          ctx.stroke();
        }
        for(let j=0;j<3700;j++){
          const a=tau*rnd();
          const w=(rnd()-.5)*pow(rnd(),2)*128;
          star((410+w)*cos(a),(axis+w)*sin(a),1+rnd()*2.2,rnd()*(bright ? .83:.4),color);
        }
        const sign=k%2?-1:1;
        flare(sign*410,0,bright?86:44,color);
        ctx.restore();
      }
    } else {
      // Fine radial rays catch light along two opposed arcs. Leave the middle
      // dark to make the user's rank the most legible part of the frame.
      for(let i=0;i<1090;i++){
        const a=tau*i/1090;
        const intensity=pow(.5+.5*cos(2*a+1.3),3);
        const len=4+pow(rnd(),3)*(20+intensity*112);
        const r=313+9*sin(a*5)+15*sin(a*2+1);
        ctx.beginPath();
        ctx.moveTo(r*cos(a),r*sin(a));
        ctx.lineTo((r+len)*cos(a),(r+len)*sin(a));
        ctx.lineWidth=.75+rnd();
        ctx.strokeStyle=sin(a-.24)<0?gold:ice;
        ctx.globalAlpha=.09+rnd()*.45;
        ctx.stroke();
      }
      for(let i=0;i<80;i++){
        const v=i/79;
        ctx.strokeStyle=v<.55?gold:ice;
        ctx.lineWidth=.73;
        ctx.globalAlpha=.06+.15*rnd();
        ctx.beginPath();
        for(let j=0;j<=560;j++){
          const a=j/560*tau;
          const r=315+43*sin(3*a+4*v)+21*cos(5*a-2*v)+14*sin(7*a+v);
          ctx.lineTo(r*cos(a),r*sin(a));
        }
        ctx.stroke();
      }
      for(let j=0;j<20500;j++){
        const a=tau*rnd();
        const r=319+17*sin(a*2+1)+(rnd()-.5)*(28+210*pow(rnd(),3));
        star(r*cos(a),r*sin(a),.9+1.8*rnd(),.15+.7*rnd(),sin(a-.24)<0?gold:ice);
      }
      flare(273,-196,74,gold);
      flare(-275,187,49,ice);
    }
    ctx.restore();
  }

  const sky = `<canvas width="1000" height="1000" aria-hidden="true"></canvas><i class="cst-orbit" aria-hidden="true"></i>`;
  if (kind==="devices") {
    const devices=(data.devices||[]).filter(device=>positive(device.tokens));
    if (!devices.length) return;
    const system=name=>{
      const key=String(name||"").toLowerCase();
      const labels={macos:"macOS",darwin:"macOS",mac:"macOS",windows:"Windows",win32:"Windows",win:"Windows",
        linux:"Linux",freebsd:"FreeBSD",android:"Android",ios:"iOS",ipados:"iPadOS",web:"Web",wsl:"WSL"};
      return Object.hasOwn(labels,key)?labels[key]:tr("panels.unknownDevice");
    };
    const count=devices.length;
    const shared=(data.account_sources||[]).filter(s=>positive(s.tokens));
    const caption=shared.map(s=>`<span>${sourceName(s.source)} ${compact(s.tokens)}</span>`).join(" · ");
    const limit=4;
    host.innerHTML=`<section class="cst cst-devices${motion}"><div class="cst-layout">
      <div class="cst-copy">
        ${heading(tr("panels.deviceTitle"))}
        <h1 class="number"><span class="digits">${count}</span><small>${count===1?tr("panels.device"):tr("panels.devices")}</small></h1>
        <div class="cst-device-list"></div>
        ${count>limit?`<div class="cst-pages"><button type="button" aria-label="${tr("panels.previousDevices")}">‹</button><span></span><button type="button" aria-label="${tr("panels.nextDevices")}">›</button></div>`:""}
        <div class="cst-note">${caption?`${tr("panels.accountLevel")} · ${caption}<br>`:""}${tr("panels.dedup")}</div>
      </div>
      <div class="cst-sky">${sky}<div class="cst-core" aria-live="polite"></div></div>
    </div></section>`;
    let page=0;
    const list=host.querySelector(".cst-device-list");
    const center=host.querySelector(".cst-core");
    const pages=host.querySelector(".cst-pages");
    const title=i=>`${system(devices[i].platform)} · ${pad(i+1)}`;
    function renderGroup() {
      const start=page*limit;
      const group=devices.slice(start,start+limit);
      const largest=Math.max(...devices.map(d=>d.tokens));
      list.innerHTML=group.map(({tokens},i)=>`<button type="button" title="${pretty(tokens)} ${unitName}" class="cst-device">
        <span>${title(start+i)}</span><i><b style="width:${100*tokens/largest}%"></b></i><strong>${compact(tokens)}</strong>
        </button>`).join("");
      let selected=-1;
      const buttons=list.querySelectorAll("button");
      function pick(i) {
        if(i===selected)return;
        selected=i;
        buttons.forEach((node,n)=>node.setAttribute("aria-pressed",n===i));
        center.innerHTML=`<small>${title(start+i)}</small><b>${compact(group[i].tokens)}</b><small class="cst-unit">${unitName}</small>`;
        if(!reduced) center.querySelector("b").animate(
          [{opacity:.15,translate:"0 5px"},{opacity:1,translate:"0 0"}],
          {duration:330,easing:"ease-out"});
        illuminate(host.querySelector("canvas"),group.length,i);
      }
      buttons.forEach((node,i)=>{node.onpointerenter=node.onfocus=node.onclick=()=>pick(i);});
      pick(0);
      if(pages){
        const [back,next]=pages.querySelectorAll("button");
        back.disabled=page===0;
        next.disabled=start+limit>=count;
        pages.querySelector("span").textContent=`${page+1} / ${Math.ceil(count/limit)}`;
        back.onclick=()=>{page--;renderGroup();};
        next.onclick=()=>{page++;renderGroup();};
      }
    }
    renderGroup();
    return;
  }

  const {rank,total_entries:total,my_tokens:mine,to,tools=[],peers=[]}=data.community;
  const ranked=positive(rank)&&positive(total)&&rank<=total;
  const crowd=tr("panels.ranked");
  const people=n=>countLabel(n,"user");
  const unit=tr("panels.totalTokens");
  const central=ranked?rank:positive(total)?total:null;
  const hero=central?pretty(central):"";
  const standing=ranked?tr("panels.myRank"):tr("panels.allTime");
  const subtitle=ranked?`${pretty(total)} ${crowd}`:positive(total)?crowd:tr("panels.popular");
  const rows=peers.filter(peer=>positive(peer.rank)&&positive(peer.total_tokens)&&peer.rank!==rank).slice(0,3);
  const podium=rows.map(peer=>`<div class="cst-peer">
    <span>${"#"+pad(peer.rank)}</span><span class="cst-mask">***</span>
    <b title="${pretty(peer.total_tokens)} ${unitName}">${compact(peer.total_tokens)}</b></div>`).join("");
  const list=tools.filter(tool=>positive(tool.tokens)&&positive(tool.users)).slice(0,3);
  const standingPercent=ranked?Math.ceil(100*rank/total):null;
  const headline=ranked && standingPercent<=10
    ? tr("panels.top",{percent:percentage(standingPercent/100,0)})
    : ranked?tr("panels.rankedTitle"):tr("panels.skyTitle");
  const date = new Date(to+"T00:00:00Z").toLocaleDateString(lang,{year:"numeric",month:"short",day:"numeric",timeZone:"UTC"});
  const lead=list[0];
  host.innerHTML=`<section class="cst cst-community${motion}"><div class="cst-layout">
    <div class="cst-sky">${sky}
      <div class="cst-core">
        ${central?`<small>${standing}</small>
        <h1 class="cst-rank" style="--len:${hero.length+(ranked?1:0)}">${ranked?"<em>#</em>":""}<span class="digits">${hero}</span></h1>`:""}
        ${!central&&lead?`<small>${sourceName(lead.source)}</small><b>${compact(lead.tokens)}</b><small class="cst-unit">${unitName}</small>`:`<small>${subtitle}</small>`}
        ${ranked&&positive(mine)?`<div class="cst-mine">${compact(mine)} ${unitName}</div>`:""}
      </div>
    </div>
    <div class="cst-copy${podium&&list.length?"":" cst-single"}">
      ${heading(central?tr("panels.allTime"):tr("panels.allTimeUsage"))}
      <div class="cst-title">${headline}</div>
      <div class="cst-date">${tr("panels.asOf",{date})}</div>
      ${podium?`<div class="cst-group">
        <div class="cst-meta">${tr("panels.topRanks")}<span>${unit}</span></div>${podium}
      </div>`:""}
      ${list.length?`<div class="cst-group">
        <button type="button" class="cst-toggle" aria-pressed="false">
          <span>${tr("panels.popular")}</span><span class="cst-mode"></span>
        </button>
        ${list.map(tool=>`<div class="cst-tool">
          <span>${mark(tool.source)}${sourceName(tool.source)}</span><i><b></b></i><strong></strong>
        </div>`).join("")}
      </div>`:""}
    </div>
  </div></section>`;
  illuminate(host.querySelector("canvas"),0,0);
  if(list.length) {
    const control=host.querySelector(".cst-toggle");
    let showUsers=false;
    function drawBars() {
      const key=showUsers?"users":"tokens";
      const largest=Math.max(...list.map(item=>item[key]));
      control.setAttribute("aria-pressed",showUsers);
      control.title=showUsers?tr("panels.toggleUsage"):tr("panels.toggleUsers");
      control.setAttribute("aria-label",control.title);
      control.querySelector(".cst-mode").textContent=(showUsers?tr("panels.users"):tr("panels.usage"))+" ⇄";
      host.querySelectorAll(".cst-tool").forEach((row,i)=>{
        const value=list[i][key];
        row.querySelector("b").style.width=100*value/largest+"%";
        row.querySelector("strong").textContent=showUsers?pretty(value):compact(value);
        row.title=people(list[i].users)+" · "+pretty(list[i].tokens)+" "+unitName;
      });
    }
    control.onclick=()=>{showUsers=!showUsers;drawBars();};
    drawBars();
  }
}
