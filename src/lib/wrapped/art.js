// One continuous drawing. Each fibre has the same parameterisation in every
// chapter, so a change of subject can move the threads instead of fading out.
function createSculpture(canvas, data) {
  const TAU = Math.PI * 2;
  const { sin, cos, sqrt, pow } = Math;
  const steps = 512;
  const strands = 124;
  const lines = steps * strands;
  const dust = 26000;
  const count = lines + dust;
  const { year, totals, monthly, hourly } = data;
  const normalize = (values) => {
    const max = Math.max(1, ...values);
    return values.map((v) => sqrt(v / max));
  };
  const months = normalize(monthly);
  const hours = normalize(hourly.length ? hourly : data.weekday);
  // Periodic cubic interpolation avoids a seam between December and January.
  function sample(a, t) {
    const u = t * a.length;
    const i = Math.floor(u);
    const f = u - i;
    const v = (offset) => a[(i + offset + a.length) % a.length];
    return v(0) + .5 * f * (v(1)-v(-1) + f * (2*v(-1)-5*v(0)+4*v(1)-v(2)
      + f * (3*(v(0)-v(1)) + v(2)-v(-1))));
  }
  let seed = (year * 731 + totals.tokens) >>> 0;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const attrs = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const speck = i >= lines;
    const u = speck ? rand() : i % steps / (steps - 1);
    const v = speck ? rand() : (Math.floor(i / steps) + .5) / strands;
    const size = speck ? pow(rand(), 5) : 0;
    const scatter = speck ? (rand() - .5) * pow(rand(), 3) : 0;
    attrs.set([u, v, size, scatter], 4 * i);
  }

  function geometry(scene) {
    const points = new Float32Array(count * 4);
    const phase = (totals.active_days % 29) * .014;
    for (let i = 0; i < count; i++) {
      const u = attrs[4*i], v = attrs[4*i+1], scatter = attrs[4*i+3];
      const a = TAU * u;
      const f = v * 2 - 1;
      const b = TAU * v;
      const m = sample(months, u);
      let x, y, z, heat;
      if (scene === 1) {
        // Orbital meridians, grouped into twelve month-weighted waves.
        const latitude = f * 1.47;
        const lon = a + 1.5 * sin(latitude * 2.1) + .22 * m;
        const r = (.68 + .18*m + .045*cos(12*a) + scatter*.32) * cos(latitude);
        x = r * cos(lon);
        z = r * sin(lon);
        y = .8 * sin(latitude) + .16 * cos(lon*2 + 2*latitude)*cos(latitude);
        heat = .48 + .48 * sin(a + latitude*2);
      } else if (scene === 4) {
        // Midnight at the top. The length of the iris follows the 24 hours.
        const density = sample(hours, u);
        const angle = a + .2 * (1-v);
        const r = .32 + v*(.20 + .32*density) + .022*sin(hours.length*a) + scatter*.4;
        x = r * sin(angle);
        y = r * cos(angle);
        z = .20 * sin(3*a + v*4);
        heat = .5 + .5*cos(a - TAU*hours.indexOf(1)/hours.length);
      } else if (scene === 5) {
        // Counter-rotating loops: the cached share opens the inner loop.
        const twist = a + .66 * sin(b);
        const r = .63 + .17 * cos(b) + .08 * cos(2*a+b) + scatter*.5;
        x = r*cos(twist);
        y = r*sin(twist) * (.48 + .5*totals.cache_hit_ratio);
        z = .58*sin(b+a*2);
        heat = .5 + .49*sin(2*a+b);
      } else if (scene === 6) {
        // A solar corona behind the medal, modulated by monthly volume.
        const r=.72+.13*v+.085*sin(8*a + b*1.4 + m) + scatter*.4;
        x=r*cos(a);
        y=r*sin(a);
        z=.19*sin(a*3+b);
        heat=.54+.4*cos(a*2+v);
      } else {
        // The monthly envelope controls the width of this folded annulus.
        const twist = 2*a + .32*sin(2*a+.4) + phase + .28;
        const width = .305 + .12*m;
        const ribbon = f*width + scatter*.50;
        const r = .59 + .064*sin(3*a+.55) + ribbon*cos(twist) + .035*cos(b*2+3*a);
        const height = .28*sin(2*a-.85) + ribbon*sin(twist) + .055*sin(b + 3*a);
        const theta = a + .16 * sin(3*a + b*.55) + .12*f;
        x = r*cos(theta);
        y = r*sin(theta);
        z = height;
        heat = .5+.5*cos(a-1.35 + .7*f + .45*sin(b));
      }
      const angle = [ .78, .29, .6, .05, 0, .84, 0 ][scene];
      const roll = [ .48, -.39, 0, -.06, 0, -.50, 0 ][scene];
      const vertical = y * cos(angle) - z * sin(angle);
      const depth = y * sin(angle) + z * cos(angle);
      points[4*i] = x*cos(roll) - vertical*sin(roll);
      points[4*i+1] = x*sin(roll) + vertical*cos(roll);
      points[4*i+2] = depth;
      points[4*i+3] = heat;
    }
    return points;
  }

  const vertex = `
    precision highp float;
    attribute vec4 fromPoint, toPoint, seed;
    uniform vec2 scale, orbit, beacon;
    uniform float clock, transition, pixel, pass, motion;
    varying vec4 light;
    void main() {
      float u=seed.x, v=seed.y, phase=6.2831853*u, wave=6.2831853*v;
      float k=smoothstep(0.,1.,clamp(transition*1.28 - v*.28,0.,1.));
      vec4 p=mix(fromPoint,toPoint,k);
      float t=clock*.47;
      float breath=sin(phase*3. + wave*.65 - t) * .048;
      p.xy += motion * (vec2(breath, .048*cos(phase*2. + t + v*3.))
              + p.xy * .033 * sin(t+phase*4.));
      // Twist the strands as the two surfaces cross, settling exactly on both shapes.
      float crossing=4.*k*(1.-k);
      float bend=crossing*(.14+.09*sin(wave));
      p.xy=mat2(cos(bend),-sin(bend),sin(bend),cos(bend))*p.xy;
      p.xy+=crossing*vec2(cos(phase+wave),sin(phase+wave))*.155;
      if (pass>.5) {
        // A small wake breaks away from the surface on the lit folds.
        float wake=sin(phase*7. + t + wave)*seed.w;
        p.xy+=motion*wake*vec2(cos(phase+t),sin(phase+t))*.42;
      }
      float c=cos(orbit.x), s=sin(orbit.x);
      p.xz=mat2(c,-s,s,c)*p.xz;
      c=cos(orbit.y); s=sin(orbit.y);
      p.yz=mat2(c,-s,s,c)*p.yz;
      float lens=1./(1.-p.z*.16);
      vec2 clip=p.xy*scale*lens;
      float bearing=dot(clip/max(.001,length(clip)),beacon);
      float lit=smoothstep(.90,1.,bearing);
      gl_Position=vec4(clip,0.,1.);
      float front=smoothstep(-.74,.72,p.z);
      float sheen=pow(.5+.5*cos(phase*3.-t*1.9+v*3.4 + sin(phase*4.)),7.);
      float pulse=pow(.5+.5*cos(phase*4.-t*3.+wave*.32),28.);
      float filaments=pow(.5+.5*cos(wave*9.+phase*2.+sin(phase*3.)*1.9),3.);
      float single=fract(sin(floor(v*124.)*14.51)*3542.353);
      float shimmer=(.48+.52*filaments)*(.56+.44*single);
      vec3 ice=mix(vec3(.14,.32,.67),vec3(.67,.88,1.),.25+.65*front);
      vec3 honey=mix(vec3(.81,.36,.115),vec3(1.,.86,.65), .2+.69*front);
      vec3 col=mix(ice, honey, smoothstep(.51,.94,p.w));
      // A wave of light runs out through the fibres under the selected month or hour.
      float ripple=lit*pow(.5+.5*cos(length(clip)*21.-clock*4.),3.);
      col=mix(col,vec3(1.,.82,.52),lit*.66+crossing*sheen*.32);
      float lum=(.36+.64*front)*(.61+sheen*1.35+pulse*.78+lit*.34+ripple*.84)*shimmer;
      if(pass<.5) {
        light=vec4(col,lum*.50*pixel);
        gl_PointSize=1.;
      } else if(pass<1.5) {
        gl_PointSize=pixel*(1.15+1.6*seed.z)*lens;
        light=vec4(col,(.24+.76*front)*(.32+seed.z+sheen+ripple)*(.78+.22*sin(t*5.+wave*17.)));
      } else {
        gl_PointSize=pixel*(17.+seed.z*23.);
        light=vec4(col,.051*lum);
      }
      light.a*=1.-smoothstep(.88,.998,max(abs(clip.x),abs(clip.y)));
    }`;
  const fragment = `
    precision highp float;
    varying vec4 light;
    uniform float pass;
    void main() {
      float alpha=light.a;
      if(pass>.5) {
        vec2 d=gl_PointCoord*2.-1.;
        alpha*=max(0.,1.-dot(d,d));
        if(pass>1.5) alpha*=pow(max(0.,1.-dot(d,d)),2.);
      }
      gl_FragColor=vec4(light.rgb,alpha);
    }`;

  let scene = 0, current = geometry(scene), previous = current;
  let gl, uniforms, origin, target;
  function init() {
    gl = canvas.getContext("webgl", { alpha: true, antialias: true, depth: false });
    if (!gl) return;
    const program = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    uniforms = {};
    for (const n of ["scale","orbit","beacon","clock","transition","pixel","pass","motion"]) {
      uniforms[n] = gl.getUniformLocation(program, n);
    }
    function attribute(name, values) {
      const loc = gl.getAttribLocation(program, name);
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 0, 0);
      return buffer;
    }
    attribute("seed", attrs);
    origin = attribute("fromPoint", previous);
    target = attribute("toPoint", current);
    const indices = new Uint16Array(strands*(steps-1)*2);
    for (let i=0, offset=0; i<lines; i++) {
      if ((i+1) % steps === 0) continue;
      indices[offset++]=i;
      indices[offset++]=i+1;
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  function ink(ctx, shape, side) {
    ctx.save();
    ctx.translate(side*.5,side*.5);
    ctx.scale(side*.455,-side*.455);
    ctx.globalCompositeOperation="lighter";
    ctx.lineWidth=1.8/side;
    for (let j=0; j<strands; j++) {
      for(let k=0;k<steps;k+=16) {
        const start=j*steps+k;
        const offset=(start+8)*4;
        ctx.beginPath();
        for(let i=start;i<=Math.min(start+16,(j+1)*steps-1);i++) {
          const lens=1/(1-.16*shape[i*4+2]);
          ctx.lineTo(shape[i*4]*lens,shape[i*4+1]*lens);
        }
        ctx.globalAlpha=.13+.06*cos(j*.32)+.08*shape[offset+2];
        ctx.strokeStyle=shape[offset+3]>.68?"#e9b875":"#75aff0";
        ctx.stroke();
      }
    }
    ctx.globalAlpha=.55;
    for(let i=lines;i<count;i+=2) {
      const lens=1/(1-.16*shape[i*4+2]);
      const r=(1.4+attrs[4*i+2]*2.4)/side;
      ctx.fillStyle=shape[4*i+3]>.68?"#f6d19b":"#9dcdff";
      ctx.fillRect(shape[i*4]*lens,shape[i*4+1]*lens,r,r);
    }
    ctx.restore();
  }

  let flat;
  function fallback() {
    gl = null;
    flat = document.createElement("canvas");
    canvas.replaceWith(flat);
    flat.id=canvas.id;
    flat.width=flat.height=1100;
    ink(flat.getContext("2d"),current,flat.width);
  }
  try { init(); } catch(err) { console.error(err); gl=null; }
  if (!gl) fallback();
  canvas.addEventListener("webglcontextlost", () => { if (gl) fallback(); });
  function resize() {
    if (!gl) return;
    const side=Math.min(1800,Math.round(canvas.clientWidth*Math.max(1.4,Math.min(2,window.devicePixelRatio||1))));
    if (side && side!==canvas.width) canvas.width=canvas.height=side;
    gl.viewport(0,0,canvas.width,canvas.height);
  }
  function setScene(next) {
    if (next===scene || next===2 || next===3) return;
    scene=next;
    previous=current;
    current=geometry(scene);
    if (gl) {
      gl.bindBuffer(gl.ARRAY_BUFFER,origin);
      gl.bufferData(gl.ARRAY_BUFFER,previous,gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER,target);
      gl.bufferData(gl.ARRAY_BUFFER,current,gl.STATIC_DRAW);
    } else {
      flat.getContext("2d").clearRect(0,0,flat.width,flat.height);
      ink(flat.getContext("2d"),current,flat.width);
    }
  }
  function draw(time, mix=1, yaw=0, pitch=0, light=[0,0]) {
    if (!gl) return;
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(uniforms.clock,time);
    gl.uniform1f(uniforms.transition,mix);
    gl.uniform1f(uniforms.pixel,canvas.width/720);
    gl.uniform1f(uniforms.motion,scene===4?0:1);
    gl.uniform2f(uniforms.orbit,yaw,pitch);
    gl.uniform2f(uniforms.beacon,light[0],light[1]);
    gl.uniform2f(uniforms.scale,.89,.89);
    gl.uniform1f(uniforms.pass,0);
    gl.drawElements(gl.LINES,strands*(steps-1)*2,gl.UNSIGNED_SHORT,0);
    gl.uniform1f(uniforms.pass,1);
    gl.drawArrays(gl.POINTS,lines,dust);
    gl.uniform1f(uniforms.pass,2);
    gl.drawArrays(gl.POINTS,lines,3600);
  }
  function paint(ctx,x,y,side) {
    ctx.save();
    ctx.translate(x,y);
    if (gl) {
      const restore=scene;
      setScene(0);
      canvas.width=canvas.height=1400;
      gl.viewport(0,0,1400,1400);
      draw(2.5);
      ctx.drawImage(canvas,0,0,side,side);
      setScene(restore);
      resize();
      draw(2.5);
    } else {
      ink(ctx,geometry(0),side);
    }
    ctx.restore();
  }
  return {setScene,resize,draw,paint,get animated(){return !!gl;}};
}
