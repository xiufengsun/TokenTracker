// One relief map, twelve light angles. This is a data portrait, not an
// astronomical calendar. The lit fraction follows each month's token volume.
function moonRelief(size, year) {
  let seed=year;
  const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
  const heights=new Float32Array(size*size);
  for(let step=64;step>=1;step/=2) {
    const length=Math.ceil(size/step)+1;
    const layer=Float32Array.from({length:length*length},random);
    for(let y=0;y<size;y++){
      const row=Math.floor(y/step)*length, v=y%step/step;
      for(let x=0;x<size;x++) {
        const idx=row+Math.floor(x/step),u=x%step/step;
        const top=layer[idx]*(1-u)+layer[idx+1]*u;
        const bottom=layer[idx+length]*(1-u)+layer[idx+length+1]*u;
        heights[y*size+x]+=(top*(1-v)+bottom*v-.5)*Math.pow(step,.48);
      }
    }
  }
  for(let i=0;i<420;i++){
    const cx=random()*size,cy=random()*size;
    const radius=1+Math.pow(random(),9)*11;
    const extent=Math.ceil(radius*1.3);
    for(let y=Math.max(0,Math.floor(cy)-extent);y<Math.min(size,cy+extent);y++){
      for(let x=Math.max(0,Math.floor(cx)-extent);x<Math.min(size,cx+extent);x++){
        const d=Math.hypot(x-cx,y-cy)/radius;
        heights[y*size+x]+=Math.sqrt(radius)*(.45*Math.exp(-Math.pow((d-.9)*7,2))-.75*Math.max(0,1-d*d));
      }
    }
  }
  return heights;
}

function drawMoon(canvas, terrain, fraction, peak, angle) {
  const n=canvas.width, ctx=canvas.getContext("2d");
  const image=ctx.createImageData(n,n);
  const sunZ=2*fraction-1;
  const sunX=Math.sqrt(Math.max(0,1-sunZ*sunZ));
  const tint=peak?[255,211,149]:[188,217,243];
  const dirX=Math.cos(angle),dirY=Math.sin(angle);
  for(let y=1;y<n-1;y++){
    for(let x=1;x<n-1;x++) {
      const a=(x-n/2)/(n*.486), b=(y-n/2)/(n*.486);
      const d=a*a+b*b;
      if(d>=1)continue;
      const i=y*n+x, z=Math.sqrt(1-d);
      const relief=(terrain[i-1]-terrain[i+1])*dirX+(terrain[i-n]-terrain[i+n])*dirY;
      const surface=(a*dirX+b*dirY)*sunX+z*sunZ;
      const light=Math.max(0,surface+.078*relief*Math.min(1,Math.max(0,surface+.1)*7));
      const albedo=Math.max(.28,.9+.06*terrain[i]);
      const value=(.083+1.02*Math.sqrt(light))*albedo+.22*Math.pow(d,13);
      for(let c=0;c<3;c++) image.data[4*i+c]=tint[c]*value;
      image.data[4*i+3]=Math.min(255,(1-d)*n*65);
    }
  }
  ctx.putImageData(image,0,0);
}

function buildYearGrid({host,data,lang,reduced}) {
  const {year,daily,monthly,totals,longest_streak:streak}=data;
  const start=Date.UTC(year,0,1), ms=86400000;
  const elapsed=Math.min(daily.length,Math.max(0,1+(Date.parse(data.asOf)-start)/ms));
  const firstAvailable=data.from ? Math.max(0,(Date.parse(data.from)-start)/ms) : 0;
  const quiet=daily.slice(firstAvailable,elapsed).filter(value=>!value).length;
  const unitName=tr("unit.tokens");
  const max=Math.max(1,...monthly), peak=monthly.indexOf(max);
  const line=quiet ? tr("panels.quiet",{days:countLabel(quiet,"day")}) : tr("panels.everyDay");
  host.innerHTML=`<section class="lunar">
    <div class="almanac">
      <div class="kicker"><span>${year}</span><i></i>${tr("panels.moons")}</div>
      <h1 class="number"><span class="digits">${totals.active_days}</span><small>${totals.active_days===1?tr("panels.activeDay"):tr("panels.activeDays")}</small></h1>
      <div class="verse">${line}</div>
      <div class="run">${tr("panels.streak")} <b>${countLabel(streak.days,"day")}</b></div>
    </div>
    <div class="moons${reduced?"":" lunar-motion"}">
      <div class="phases rise"></div>
      <div class="lunation" hidden></div>
      <div class="moon-readout" role="status"></div>
    </div>
  </section>`;
  const phases=host.querySelector(".phases");
  const detail=host.querySelector(".lunation");
  const readout=host.querySelector(".moon-readout");
  const terrain=moonRelief(240,year);
  const monthButtons=[];
  const instructions=tr("panels.pickMonth");
  readout.textContent=instructions;
  const point=(index,count,radius)=>{
    const a=2*Math.PI*index/count;
    return `left:${50+radius*Math.sin(a)}%;top:${50-radius*Math.cos(a)}%;`;
  };
  // The moon stays on the same visual path when the day ring opens and closes.
  function glideMoon(from,canvas) {
    const to=canvas.getBoundingClientRect();
    const x=from.left-to.left+(from.width-to.width)/2;
    const y=from.top-to.top+(from.height-to.height)/2;
    canvas.animate([
      {transform:`translate(${x}px,${y}px) scale(${from.width/to.width})`},
      {transform:"none"}
    ],{duration:480,easing:"cubic-bezier(.18,.8,.2,1)"});
  }
  let activeMonth=0;
  function close() {
    const source=detail.querySelector("canvas").getBoundingClientRect();
    detail.hidden=true;detail.replaceChildren();phases.hidden=false;
    if(!reduced) glideMoon(source,monthButtons[activeMonth].querySelector("canvas"));
    readout.textContent=instructions;
    monthButtons[activeMonth].focus({preventScroll:true});
  }
  function openMonth(i,offset,series) {
    activeMonth=i;
    const source=monthButtons[i].querySelector("canvas").getBoundingClientRect();
    phases.classList.remove("rise");
    phases.hidden=true;
    detail.hidden=false;
    const totalDays=series.length;
    const peakDay=Math.max(firstAvailable-offset,series.indexOf(Math.max(...series)));
    let selected=peakDay;
    const dateFormat=new Intl.DateTimeFormat(lang,{month:"short",day:"numeric",weekday:"short",timeZone:"UTC"});
    const name=d=>dateFormat.format(start+(offset+d)*ms);
    const value=d=>offset+d<firstAvailable?tr("panels.outside"):
      offset+d>=elapsed&&!series[d]?tr("panels.upcoming"):pretty(series[d])+" "+unitName;
    detail.innerHTML=`<button class="return" aria-label="${tr("panels.backYear")}"><canvas width="240" height="240"></canvas>
      <b>${monthLabel(i)}</b><small>← ${tr("panels.year")}</small></button>`+
      series.map((tokens,d)=>`<button class="moon-day" style="${point(d,totalDays,45)}--intensity:${tokens ? .47+.53*Math.sqrt(tokens/Math.max(1,series[peakDay])):.28}"
        aria-label="${name(d)} · ${value(d)}">${d+1}</button>`).join("");
    const back=detail.querySelector(".return");
    back.querySelector("canvas").getContext("2d").drawImage(monthButtons[i].querySelector("canvas"),0,0);
    if(!reduced) glideMoon(source,back.querySelector("canvas"));
    back.onclick=close;
    const buttons=detail.querySelectorAll(".moon-day");
    function inspect(d) {
      readout.textContent=name(d)+"   /   "+value(d);
      buttons.forEach((b,k)=>b.classList.toggle("pinned",d===k));
    }
    buttons.forEach((button,d)=>{
      button.onpointerenter=button.onfocus=()=>inspect(d);
      button.onpointerleave=()=>inspect(selected);
      button.onclick=()=>{selected=d;inspect(d);};
    });
    detail.onkeydown=event=>{
      if(event.key==="Escape") {event.stopPropagation();close();return;}
      const diff={ArrowRight:1,ArrowLeft:-1,ArrowDown:7,ArrowUp:-7}[event.key];
      if(!diff)return;
      event.stopPropagation();event.preventDefault();
      selected=(selected+diff+totalDays)%totalDays;
      buttons[selected].focus();
    };
    inspect(selected);
    back.focus({preventScroll:true});
  }
  monthly.forEach((amount,i)=>{
    const offset=(Date.UTC(year,i,1)-start)/ms;
    const end=(Date.UTC(year,i+1,1)-start)/ms;
    const series=daily.slice(offset,end);
    const active=series.filter(Boolean).length;
    const dayMax=Math.max(1,...series);
    const fraction=amount ? .10+.88*Math.pow(amount/max,.8):0;
    const button=document.createElement("button");
    button.disabled=end<=firstAvailable;
    button.className="phase"+(i===peak?" fullest":"");
    button.style.setProperty("--i",i);
    const label=monthLabel(i)+"  /  "+(button.disabled?tr("panels.outside"):
      offset>=elapsed&&!amount?tr("panels.upcoming"):countLabel(active,"day")+"  /  "+pretty(amount)+" "+unitName);
    button.setAttribute("aria-label",label);
    button.innerHTML=`<span class="moon-face"><canvas width="240" height="240"></canvas>${
      series.map((tokens,d)=>`<i style="${point(d,series.length,48)}opacity:${tokens ? .32+.52*Math.sqrt(tokens/dayMax):.06}"></i>`).join("")}
      </span><small>${monthLabel(i)}</small>`;
    drawMoon(button.querySelector("canvas"),terrain,fraction,i===peak,-.76+i*.12);
    button.onfocus=button.onpointerenter=()=>{if(!phases.hidden)readout.textContent=label;};
    button.onblur=button.onpointerleave=()=>{if(!phases.hidden)readout.textContent=instructions;};
    button.onclick=()=>openMonth(i,offset,series);
    phases.appendChild(button);monthButtons.push(button);
  });
}
