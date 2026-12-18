// Engraving and print use the same distinction as the Wrapped API.
function distinction({ persona }, lang) {
  const zh = lang.startsWith("zh");
  const titleKey = "award.title." + persona.id;
  return {
    title: Object.hasOwn(messages, titleKey) ? tr(titleKey) : tr("award.year"),
    subtitle: tr("award.subtitle"),
    reason: persona.reasons?.[lang] || (zh ? persona.reasonZh : persona.reasonEn) || "",
  };
}

// The same dial feeds the offline Canvas print and the lit WebGL surface.
// Only the central relief comes from the artwork. The year and individual
// daily cuts in the chapter ring are always engraved from this report.
function engraveMedal(plate, image, { persona, daily = [], year }, bolt) {
  const c = plate.getContext("2d");
  c.translate(600, 600);
  function disk(radius, color) {
    c.beginPath();
    c.arc(0, 0, radius, 0, Math.PI * 2);
    c.fillStyle = color;
    c.fill();
  }
  function ring(radius, width, color) {
    c.beginPath();
    c.arc(0, 0, radius, 0, Math.PI * 2);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
  }
  const gold = c.createLinearGradient(-421, -414, 420, 410);
  const stops = ["#8b7157","#ffefd1","#a98b6b","#44372c","#eed9b9","#fff1dc",
    "#987853","#69533c","#d9c3a2","#755336","#e9d2b4"];
  stops.forEach((color, i) => gold.addColorStop(i / (stops.length - 1), color));
  disk(594, gold);
  ring(592, 2, "#fff2dbb0");
  for (let r = 575; r < 591; r += 1.5) {
    ring(r, .58, "#22130755");
  }
  ring(574, 3, "#201912");
  ring(571, 1, gold);
  const steel = c.createLinearGradient(-410, -385, 430, 400);
  steel.addColorStop(0, "#262424");
  steel.addColorStop(.55, "#100f10");
  steel.addColorStop(1, "#292727");
  disk(570, steel);
  // Reserve the lower arc for the year. Jan 1 is at 12 o'clock.
  const peak = Math.max(1, ...daily);
  const arc = Math.PI * 2 - .40;
  daily.forEach((amount, day) => {
    const angle = arc * day / daily.length;
    const value = Math.sqrt(amount / peak);
    c.save();
    c.rotate(angle > arc / 2 ? angle + .40 : angle);
    c.fillStyle = "#09080a";
    const length = 5 + 35 * value;
    c.fillRect(-1.6, -521, 3.5, -length);
    c.fillStyle = value ? "#efd5b0" : "#756957";
    c.globalAlpha = .58 + .42 * value;
    c.fillRect(-.6, -521, 1.15 + value * 1.2, -length);
    c.restore();
  });
  c.font = '34px Georgia, "Times New Roman", serif';
  c.textAlign = "center";
  Array.from(String(year)).forEach((ch, i) => {
    c.save();
    c.rotate((1.5 - i) * .076);
    c.fillStyle = "#030204";
    c.fillText(ch, 1, 558);
    c.fillStyle = "#e1c7a5";
    c.fillText(ch, 0, 556);
    c.restore();
  });
  disk(519, "#090909");
  if (image) {
    const { cx, cy, radius } = persona.emblem;
    const size = image.naturalWidth;
    c.save();
    c.clip();
    c.drawImage(image, (cx - radius) * size, (cy - radius) * size,
      radius * 2 * size, radius * 2 * size, -519, -519, 1038, 1038);
    c.restore();
  } else {
    const mark = new DOMParser().parseFromString(bolt, "image/svg+xml").documentElement;
    const box = mark.viewBox.baseVal;
    c.save();
    c.scale(480 / box.width, 480 / box.height);
    c.translate(-box.x - box.width / 2, -box.y - box.height / 2);
    c.fillStyle = gold;
    c.fill(new Path2D(mark.querySelector("path").getAttribute("d")));
    c.restore();
  }
  ring(519, 2, "#050405");
  ring(520, 1, "#f7d3a85c");
  if (image && persona.id === "token_titan") {
    // The voyager's star projects over the chapter ring. Keep its two points
    // from being cut flat by the circular aperture (coordinates on the die).
    const { cx, cy, radius } = persona.emblem;
    const scale = 519 / (radius * image.naturalWidth);
    c.save();
    c.beginPath();
    c.arc(0, 0, 593, 0, Math.PI * 2);
    c.clip();
    c.scale(scale, scale);
    c.translate(-cx * image.naturalWidth, -cy * image.naturalHeight);
    c.clip(new Path2D("M884 275 Q944 237 998 178 L953 276 L1028 306 L939 298 L899 312Z"));
    c.drawImage(image, 0, 0);
    c.restore();
  }
}

function createMedal(host, data, bolt) {
  const plate = document.createElement("canvas");
  const canvas = document.createElement("canvas");
  for (const el of [plate, canvas]) el.width = el.height = 1200;
  const gl = canvas.getContext("webgl", { alpha:true, depth:false, antialias:true });
  let clock, tilt;
  function setup() {
    const program=gl.createProgram();
    function compile(type,source){
      const shader=gl.createShader(type);
      gl.shaderSource(shader,source);gl.compileShader(shader);
      if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program,shader);gl.deleteShader(shader);
    }
    compile(gl.VERTEX_SHADER,`
      attribute vec2 pos;
      varying vec2 uv;
      void main(){uv=pos;gl_Position=vec4(pos,0.,1.);}`);
    compile(gl.FRAGMENT_SHADER,`
      precision highp float;
      uniform float t;
      uniform vec2 tilt;
      uniform vec3 alloy;
      uniform sampler2D face;
      varying vec2 uv;
      float heightAt(vec2 p){return dot(texture2D(face,p).rgb,vec3(.36,.54,.1));}
      void main(){
        // Intersect the view ray with the inclined face. The edge is the
        // projection of the same disc swept backwards along its axis.
        vec3 axis=normalize(vec3(tilt,1.));
        vec3 right=normalize(vec3(axis.z,0.,-axis.x));
        vec3 up=cross(axis,right);
        vec3 eye=vec3(0.,0.,4.);
        vec3 ray=vec3(uv,-4.);
        vec3 hit=eye-ray*(dot(axis,eye)/dot(axis,ray));
        vec2 p=vec2(dot(hit,right),dot(hit,up))/.86;
        float r=length(p);
        float a=atan(p.y,p.x);
        vec2 tex=.5+.5*p*vec2(1.,-1.);
        vec4 surface=texture2D(face,tex);
        if(surface.a<.5){
          vec2 rim=p+tilt*.08;
          if(texture2D(face,.5+.5*rim*vec2(1.,-1.)).a<.5) discard;
          float edge=.55+.35*cos(a*240.+18.*r);
          gl_FragColor=vec4(alloy*edge,1.);
          return;
        }
        vec3 base=surface.rgb;
        vec2 d=vec2(.002,0.);
        vec2 reliefSlope=vec2(heightAt(tex-d)-heightAt(tex+d),heightAt(tex+d.yx)-heightAt(tex-d.yx));
        // Vary only the incident light and the viewing angle. The relief and
        // engraving share one rigid face. Raking light catches the bevels.
        float edge=smoothstep(.95,.965,r)-smoothstep(.979,.993,r);
        vec2 slope=reliefSlope*.6+p*(.08+.3*edge);
        vec3 normal=normalize(axis+right*slope.x+up*slope.y);
        vec3 view=normalize(-ray);
        vec3 sun=normalize(vec3(-.48+.56*sin(t*.62),.42+.24*cos(t*.78),1.));
        vec3 ref=reflect(-view,normal);
        float shine=pow(max(dot(ref,sun),0.),34.);
        float sweep=pow(.5+.5*cos(ref.x*4.+ref.y*2.+p.x*2.+t*.88),14.);
        float metal=smoothstep(.07,.64,dot(base,vec3(.45,.45,.1)));
        vec3 result=base*(.86+.16*max(dot(normal,sun),0.));
        result+=mix(alloy,vec3(1.),.38)*(shine*.23+sweep*.15)*metal;
        result+=alloy*pow(.5+.5*cos(2.*a-t*.9),18.)*.32*edge;
        gl_FragColor=vec4(result,1.);
      }`);
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const loc=gl.getAttribLocation(program,"pos");
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
    gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0);
    gl.bindTexture(gl.TEXTURE_2D,gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,plate);
    gl.uniform3f(gl.getUniformLocation(program,"alloy"),.94,.78,.59);
    clock=gl.getUniformLocation(program,"t");
    tilt=gl.getUniformLocation(program,"tilt");
  }
  function draw(t,x=0,y=0) {
    if(!clock) return;
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(clock,t);
    gl.uniform2f(tilt,.085*Math.sin(t*.7)+x*.47,.07*Math.cos(t*.56)-y*.47);
    gl.drawArrays(gl.TRIANGLES,0,3);
  }
  function paint(ctx,x,y,side) {
    if(clock) {draw(1.4);ctx.drawImage(canvas,x,y,side,side);}
    else ctx.drawImage(plate,x+.07*side,y+.07*side,.86*side,.86*side);
  }
  async function prepare() {
    let image;
    if (data.persona.emblem?.src) {
      image = new Image();
      image.src = data.persona.emblem.src;
      await image.decode();
    }
    engraveMedal(plate, image, data, bolt);
    if (gl) {
      try { setup(); } catch (error) { console.error(error); }
    }
    host.replaceChildren(clock ? canvas : plate);
    // Reduced-motion playback may have stopped requesting frames before decode.
    draw(0);
  }
  canvas.addEventListener("webglcontextlost", () => {
    clock = null;
    host.replaceChildren(plate);
  });
  return { paint, draw, ready: prepare() };
}
