/**
 * WebGL2 Radar scope renderer inspired by React Bits Radar.
 * Zero external dependencies, CSS-token driven colors (no hardcoded hex/rgb),
 * automatic pause on offscreen / hidden tab / prefers-reduced-motion.
 */

const QUAD_VERTEX = `#version 300 es
in vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const CAMERA = `
uniform vec2 uResolution;
uniform vec2 uCenter;
uniform float uViewHeight;
uniform float uFocal;
uniform float uDistance;
uniform float uTilt;
`;

const SCENE = `#version 300 es
precision highp float;
${CAMERA}
uniform float uMode;
uniform float uSweep;
uniform float uSwept;
uniform float uDirection;
uniform float uCycle;
uniform float uTrail;
uniform float uRings;
uniform float uSpokes;
uniform float uTicks;
uniform float uGrid;
uniform float uLine;
uniform float uClutter;
uniform float uTime;
uniform vec3 uAccent;
uniform vec3 uHeat;
uniform float uIntro;
uniform float uRange;
uniform float uPixel;
out vec4 outColor;

const float TAU = 6.28318531;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float stroke(float distance, float width) {
  float w = max(width, 1.0) * 0.5;
  return clamp(w + 0.5 - distance, 0.0, 1.0) * min(width, 1.0);
}

void main() {
  vec2 s = (gl_FragCoord.xy - uCenter) / uViewHeight;
  float ct = cos(uTilt);
  float st = sin(uTilt);
  vec3 forward = vec3(0.0, st, -ct);
  vec3 up = vec3(0.0, ct, st);
  vec3 dir = forward * uFocal + vec3(s.x, 0.0, 0.0) + up * s.y;
  vec3 eye = vec3(0.0, -uDistance * st, uDistance * ct);
  float hit = -eye.z / min(dir.z, -0.00001);
  vec2 p = eye.xy + dir.xy * hit;
  float r = length(p);
  vec2 dpdx = dFdx(p);
  vec2 dpdy = dFdy(p);
  if (dir.z > -0.0001 || r > 1.3) {
    outColor = vec4(0.0);
    return;
  }
  vec2 radial = p / max(r, 0.00001);
  vec2 tangent = vec2(radial.y, -radial.x);
  float pxR = max(length(vec2(dot(radial, dpdx), dot(radial, dpdy))), 0.000001);
  float pxT = max(length(vec2(dot(tangent, dpdx), dot(tangent, dpdy))), 0.000001);
  float bearing = r > 0.00001 ? atan(p.x, p.y) : 0.0;
  float turn = fract(bearing / TAU + 1.0);
  float inside = 1.0 - smoothstep(1.0 - pxR, 1.0 + pxR, r);

  float ringCoord = r * uRings;
  float ringIndex = clamp(floor(ringCoord + 0.5), 1.0, max(uRings - 1.0, 1.0));
  float rings = stroke(abs(ringCoord - ringIndex) / uRings / pxR, uLine) * step(ringIndex, uRings - 0.5);
  float arc = clamp(uIntro * (uRings + 3.0) - ringIndex, 0.0, 1.0) * 1.02;
  rings *= 1.0 - smoothstep(arc - 0.01, arc, turn);
  float outerArc = clamp(uIntro * (uRings + 3.0) - uRings, 0.0, 1.0) * 1.02;
  float outer = stroke(abs(r - 1.0) / pxR, uLine * 1.15) * (1.0 - smoothstep(outerArc - 0.01, outerArc, turn));

  float tickCoord = turn * 180.0;
  float tickIndex = floor(tickCoord + 0.5);
  float major = 1.0 - step(0.5, mod(tickIndex, 15.0));
  float middle = 1.0 - step(0.5, mod(tickIndex, 5.0));
  float tickLength = mix(mix(0.016, 0.03, middle), 0.05, major);
  float tickRadial = clamp((r - 1.0) / pxR + 0.5, 0.0, 1.0) * clamp((1.0 + tickLength - r) / pxR + 0.5, 0.0, 1.0);
  float spacing = TAU / 180.0 * r / pxT;
  float ticks = stroke(abs(tickCoord - tickIndex) / 180.0 * TAU * r / pxT, uLine) * tickRadial;
  ticks *= mix(mix(0.42 * smoothstep(2.5, 5.0, spacing), 0.7, middle), 1.0, major) * uTicks;
  ticks *= smoothstep(0.55, 0.9, uIntro);

  float spokeTotal = max(uSpokes, 1.0);
  float spokeCoord = turn * spokeTotal;
  float spokeIndex = floor(spokeCoord + 0.5);
  float spokes = stroke(abs(spokeCoord - spokeIndex) / spokeTotal * TAU * r / pxT, uLine) * smoothstep(0.05, 0.16, r);
  spokes *= inside * step(0.5, uSpokes);
  float cardinalCoord = turn * 4.0;
  float cardinal = stroke(abs(cardinalCoord - floor(cardinalCoord + 0.5)) / 4.0 * TAU * r / pxT, uLine) * smoothstep(0.02, 0.08, r) * inside;
  float hub = stroke(abs(r - 0.022) / pxR, uLine);
  float spokesIn = smoothstep(0.35, 0.8, uIntro);
  float axisDistance = abs(cardinalCoord - floor(cardinalCoord + 0.5)) / 4.0 * TAU * r / pxT;
  float rangeCoord = r * uRings * 5.0;
  float rangeMark = stroke(abs(rangeCoord - floor(rangeCoord + 0.5)) / (uRings * 5.0) / pxR, uLine);
  rangeMark *= 1.0 - smoothstep(3.0 * uPixel - 0.5, 3.0 * uPixel + 0.5, axisDistance);
  rangeMark *= smoothstep(0.06, 0.12, r) * inside;
  float bezel = stroke(abs(r - 1.065) / pxR, uLine) * uTicks * smoothstep(0.6, 0.95, uIntro);

  float grid = rings * 0.12 + outer * 0.24 + ticks * 0.22 + bezel * 0.08;
  grid += (spokes * 0.05 + cardinal * 0.08 + hub * 0.22 + rangeMark * 0.16) * spokesIn;
  grid *= uGrid;

  float behind;
  float edge;
  float trail;
  float lastPass;
  if (uMode < 0.5) {
    float ahead = fract((bearing - uSweep) / TAU + 0.5) - 0.5;
    behind = fract(uDirection * (uSweep - bearing) / TAU) * TAU;
    edge = stroke(abs(ahead) * TAU * r / pxT, uLine * 1.4) * smoothstep(0.0, 0.04, r) * inside;
    trail = exp(-behind / uTrail) * (1.0 - smoothstep(uSwept - 0.15, uSwept, behind));
    lastPass = floor(uCycle - behind / TAU);
  } else {
    behind = uSweep - r;
    edge = stroke(abs(behind) / pxR, uLine * 1.4) * inside;
    trail = behind >= 0.0 ? exp(-behind / uTrail) : 0.0;
    lastPass = behind >= 0.0 ? uCycle : uCycle - 1.0;
  }
  float sweepIn = smoothstep(0.45, 1.0, uIntro);
  trail *= inside * sweepIn;
  edge *= sweepIn;
  float glowTrail = trail > 0.0 ? pow(trail, 0.45) : 0.0;

  float returns = 0.0;
  if (uClutter > 0.0 && trail > 0.004) {
    float radialBin = floor(r * 120.0);
    float count = max(8.0, floor(radialBin * 5.0));
    float angularBin = floor(turn * count);
    vec2 drift = vec2(lastPass * 0.173, lastPass * 0.291);
    float weather = noise(p * 3.2 + drift) * 0.65 + noise(p * 7.1 - drift) * 0.35;
    float cluster = smoothstep(0.5, 0.78, weather);
    float density = uClutter * (0.02 + 0.35 * cluster) * (1.0 - smoothstep(0.55, 1.0, r));
    vec2 binSeed = vec2(radialBin, angularBin) + lastPass * 17.13;
    float speck = step(1.0 - density, hash(binSeed));
    vec2 inBin = vec2(fract(r * 120.0), fract(turn * count)) - 0.5;
    float shape = 1.0 - smoothstep(0.18, 0.5, length(inBin));
    speck *= shape * (0.45 + 0.55 * hash(binSeed + 7.7));
    returns = (speck * 1.1 + cluster * 0.16 * uClutter) * trail;
  }

  float heat = uHeat.z * exp(-dot(p - uHeat.xy, p - uHeat.xy) / 0.035);
  float lit = clamp(glowTrail * 0.9 + heat * 0.55, 0.0, 1.0);
  vec3 lineColor = mix(vec3(1.0), uAccent, lit);
  vec3 light = lineColor * grid * (1.0 + glowTrail * 3.0 + heat * 2.4);
  float fill = trail * 0.11 * (0.35 + 0.65 * smoothstep(0.0, 0.6, r));
  light += uAccent * (fill + returns * 0.55);
  light += mix(uAccent, vec3(1.0), 0.3) * edge * 1.3;
  outColor = vec4(light * uRange, 1.0);
}`;

const SPRITE_VERTEX = `#version 300 es
in vec2 aCorner;
in vec4 aSprite;
in vec4 aStyle;
${CAMERA}
out vec2 vLocal;
out vec4 vStyle;
out float vKind;
void main() {
  float ct = cos(uTilt);
  float st = sin(uTilt);
  float c = cos(aStyle.w);
  float s = sin(aStyle.w);
  vec2 local = aCorner * 1.25;
  vec2 offset = vec2(c * local.x - s * local.y, s * local.x + c * local.y) * aSprite.z;
  vec3 world = vec3(aSprite.xy + offset, 0.0);
  vec3 eye = vec3(0.0, -uDistance * st, uDistance * ct);
  vec3 rel = world - eye;
  float xc = rel.x;
  float yc = dot(rel, vec3(0.0, ct, st));
  float zc = max(dot(rel, vec3(0.0, st, -ct)), 0.0001);
  vec2 center = uCenter / uResolution * 2.0 - 1.0;
  gl_Position = vec4(center * zc + 2.0 * uFocal * uViewHeight * vec2(xc, yc) / uResolution, 0.0, zc);
  vLocal = local;
  vStyle = aStyle;
  vKind = aSprite.w;
}`;

const SPRITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec4 vStyle;
in float vKind;
uniform vec3 uAccent;
uniform float uRange;
out vec4 outColor;
void main() {
  float shape;
  vec3 tint;
  if (vKind < 0.5) {
    float d = length(vLocal * vec2(0.62, 1.0));
    float aa = max(fwidth(d), 0.0001);
    shape = clamp((1.0 - d) / aa + 0.5, 0.0, 1.0);
    shape *= 0.5 + 0.5 * exp(-d * d * 2.5);
    tint = mix(uAccent, vec3(1.0), vStyle.y * 0.45 * exp(-d * d * 5.0));
  } else {
    float d = length(vLocal);
    float aa = max(fwidth(d), 0.0001);
    shape = clamp(1.0 - abs(d - 1.0) / (aa * 0.75), 0.0, 1.0);
    tint = mix(uAccent, vec3(1.0), 0.2);
  }
  outColor = vec4(tint * shape * vStyle.x * uRange, 1.0);
}`;

const DOWN = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uTexel;
uniform vec2 uTarget;
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uTarget;
  vec4 sum = texture(uSource, uv) * 4.0;
  sum += texture(uSource, uv - uTexel);
  sum += texture(uSource, uv + uTexel);
  sum += texture(uSource, uv + vec2(uTexel.x, -uTexel.y));
  sum += texture(uSource, uv - vec2(uTexel.x, -uTexel.y));
  outColor = sum / 8.0;
}`;

const UP = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform sampler2D uBase;
uniform vec2 uTexel;
uniform vec2 uTarget;
out vec4 outColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uTarget;
  vec2 h = uTexel * 0.5;
  vec4 sum = texture(uSource, uv + vec2(-h.x * 2.0, 0.0));
  sum += texture(uSource, uv + vec2(h.x * 2.0, 0.0));
  sum += texture(uSource, uv + vec2(0.0, -h.y * 2.0));
  sum += texture(uSource, uv + vec2(0.0, h.y * 2.0));
  sum += texture(uSource, uv + vec2(-h.x, h.y)) * 2.0;
  sum += texture(uSource, uv + h) * 2.0;
  sum += texture(uSource, uv + vec2(h.x, -h.y)) * 2.0;
  sum += texture(uSource, uv - h) * 2.0;
  outColor = sum / 12.0 + texture(uBase, uv);
}`;

const COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uResolution;
uniform float uExposure;
uniform float uGlow;
uniform float uGrain;
uniform float uFade;
uniform float uOpacity;
uniform float uTime;
uniform float uLightMode;
uniform vec4 uBackground;
out vec4 outColor;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float smootherstep(float edge, float x) {
  float t = clamp(x / max(edge, 0.0001), 0.0, 1.0);
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 hdr = texelFetch(uScene, ivec2(gl_FragCoord.xy), 0).rgb * uExposure;
  vec3 bloom = texture(uBloom, uv).rgb * uExposure * uGlow * 0.5;
  float edge = uFade * 0.5;
  float mask = smootherstep(edge, uv.x) * smootherstep(edge, 1.0 - uv.x) * smootherstep(edge, uv.y) * smootherstep(edge, 1.0 - uv.y);
  mask *= uOpacity;
  float grain = (hash(gl_FragCoord.xy + fract(uTime * 7.31) * 113.0) - 0.5) * uGrain;
  vec4 color;
  if (uLightMode > 0.5) {
    float bloomPeak = max(bloom.r, max(bloom.g, bloom.b));
    float bloomLow = min(bloom.r, min(bloom.g, bloom.b));
    vec3 total = hdr + bloom * 0.3 * (bloomPeak - bloomLow) / max(bloomPeak, 0.0001);
    float peak = max(total.r, max(total.g, total.b));
    vec3 hue = total / max(peak, 0.0001);
    float tone = dot(hue, vec3(0.2126, 0.7152, 0.0722));
    float depth = mix(0.36, 0.09, smoothstep(0.06, 0.7, peak));
    vec3 ink = pow(clamp(hue * min(1.0, depth / max(tone, 0.001)), 0.0, 1.0), vec3(1.0 / 2.2));
    float alpha = clamp((1.0 - exp(-peak * 2.6)) * (1.0 + grain), 0.0, 1.0) * mask;
    color = vec4(ink * alpha, alpha);
  } else {
    vec3 mapped = 1.0 - exp(-(hdr + bloom));
    float level = max(mapped.r, max(mapped.g, mapped.b));
    mapped = clamp(mapped + grain * level, 0.0, 1.0) * mask;
    color = vec4(mapped, max(mapped.r, max(mapped.g, mapped.b)));
  }
  vec4 back = vec4(uBackground.rgb * uBackground.a, uBackground.a);
  outColor = color + back * (1.0 - color.a);
}`;

const TAU = Math.PI * 2;
const MAX_TARGETS = 16;
const HISTORY = 4;
const FOCAL = 2;
const INTRO_SECONDS = 1.8;
const MAX_RENDER_DIM = 2560;
const BLOOM_LEVELS = 5;
const FALLBACK_LINEAR_EMERALD = [0.044, 0.87, 0.32];

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

function link(gl, vertexSource, fragmentSource, attributes) {
  const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!vertex || !fragment) {
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    return null;
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  attributes.forEach((name, index) => gl.bindAttribLocation(program, index, name));
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const uniforms = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i += 1) {
    const info = gl.getActiveUniform(program, i);
    if (info) uniforms[info.name] = gl.getUniformLocation(program, info.name);
  }
  return { program, uniforms };
}

function spawnTarget(rng, inward) {
  const angle = rng() * TAU;
  const radius = inward ? 0.94 : 0.2 + rng() * 0.68;
  const heading = inward ? angle + Math.PI + (rng() - 0.5) * 1.6 : rng() * TAU;
  return {
    x: Math.sin(angle) * radius,
    y: Math.cos(angle) * radius,
    heading,
    velocity: 0.012 + rng() * 0.028,
    turn: (rng() - 0.5) * 0.16,
  };
}

export function normalizeRadarSettings(opts) {
  return {
    colorVar: String(opts.colorVar || "--radar-phosphor"),
    mode: opts.mode === "pulse" ? "pulse" : "sweep",
    speed: Number.isFinite(opts.speed) ? opts.speed : 0.9,
    trail: clamp(Number.isFinite(opts.trail) ? opts.trail : 0.38, 0.02, 1),
    scale: Math.max(0.05, Number.isFinite(opts.scale) ? opts.scale : 1.45),
    ringCount: Math.round(clamp(Number.isFinite(opts.ringCount) ? opts.ringCount : 6, 1, 24)),
    spokeCount: Math.round(clamp(Number.isFinite(opts.spokeCount) ? opts.spokeCount : 12, 0, 72)),
    ticks: opts.ticks !== false,
    targets: Math.round(clamp(Number.isFinite(opts.targets) ? opts.targets : 6, 0, MAX_TARGETS)),
    clutter: clamp(Number.isFinite(opts.clutter) ? opts.clutter : 0.35, 0, 1),
    glow: Math.max(0, Number.isFinite(opts.glow) ? opts.glow : 1.1),
    brightness: Math.max(0, Number.isFinite(opts.brightness) ? opts.brightness : 1.12),
    gridOpacity: clamp(Number.isFinite(opts.gridOpacity) ? opts.gridOpacity : 0.95, 0, 2),
    lineWidth: clamp(Number.isFinite(opts.lineWidth) ? opts.lineWidth : 1.0, 0.25, 4),
    tilt: (clamp(Number.isFinite(opts.tilt) ? opts.tilt : 30, 0, 80) * Math.PI) / 180,
    centerX: Number.isFinite(opts.centerX) ? opts.centerX : 0.8,
    centerY: Number.isFinite(opts.centerY) ? opts.centerY : 0.56,
    mouseInteraction: opts.mouseInteraction !== false,
    intro: opts.intro !== false,
    grain: Math.max(0, Number.isFinite(opts.grain) ? opts.grain : 0.025),
    fade: clamp(Number.isFinite(opts.fade) ? opts.fade : 0, 0, 1),
    opacity: clamp(Number.isFinite(opts.opacity) ? opts.opacity : 1, 0, 1),
    lightMode: Boolean(opts.lightMode),
    paused: Boolean(opts.paused),
  };
}

export function mountRadarScope(container, canvas, settingsRef) {
  const gl = canvas?.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: false,
  });
  if (!container || !canvas || !gl) return null;

  const createTarget = () => ({
    texture: gl.createTexture(),
    framebuffer: gl.createFramebuffer(),
    width: 0,
    height: 0,
    complete: false,
  });

  const releaseTarget = (target) => {
    if (!target) return;
    if (target.texture) gl.deleteTexture(target.texture);
    if (target.framebuffer) gl.deleteFramebuffer(target.framebuffer);
  };

  const initGpuResources = () => {
    if (gl.isContextLost()) return null;
    const extFloat = gl.getExtension("EXT_color_buffer_float");
    const extHalfFloat = !extFloat ? gl.getExtension("EXT_color_buffer_half_float") : null;
    const hasFloatTargets = Boolean(extFloat || extHalfFloat);
    const programs = {
      scene: link(gl, QUAD_VERTEX, SCENE, ["aPosition"]),
      sprite: link(gl, SPRITE_VERTEX, SPRITE_FRAGMENT, ["aCorner", "aSprite", "aStyle"]),
      down: hasFloatTargets ? link(gl, QUAD_VERTEX, DOWN, ["aPosition"]) : null,
      up: hasFloatTargets ? link(gl, QUAD_VERTEX, UP, ["aPosition"]) : null,
      composite: link(gl, QUAD_VERTEX, COMPOSITE, ["aPosition"]),
    };
    const required = hasFloatTargets
      ? [programs.scene, programs.sprite, programs.down, programs.up, programs.composite]
      : [programs.scene, programs.sprite, programs.composite];
    if (required.some((entry) => !entry)) {
      for (const entry of Object.values(programs)) {
        if (entry) gl.deleteProgram(entry.program);
      }
      return null;
    }

    const quadBuffer = gl.createBuffer();
    const quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const cornerBuffer = gl.createBuffer();
    const instanceBuffer = gl.createBuffer();
    const spriteVao = gl.createVertexArray();
    gl.bindVertexArray(spriteVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
    for (let attribute = 1; attribute <= 2; attribute += 1) {
      gl.enableVertexAttribArray(attribute);
      gl.vertexAttribPointer(attribute, 4, gl.FLOAT, false, 32, (attribute - 1) * 16);
      gl.vertexAttribDivisor(attribute, 1);
    }
    gl.bindVertexArray(null);

    return {
      floatTargets: hasFloatTargets,
      range: hasFloatTargets ? 1 : 0.25,
      programs,
      quadBuffer,
      quadVao,
      cornerBuffer,
      instanceBuffer,
      spriteVao,
      scene: createTarget(),
      down: hasFloatTargets ? Array.from({ length: BLOOM_LEVELS + 1 }, createTarget) : [],
      up: hasFloatTargets ? Array.from({ length: BLOOM_LEVELS }, createTarget) : [],
    };
  };

  let gpu = initGpuResources();
  if (!gpu) return null;

  const releaseBloomTargets = (g) => {
    for (const target of [...g.down, ...g.up]) releaseTarget(target);
    g.down.length = 0;
    g.up.length = 0;
  };

  const allocateTargetStorage = (target, width, height, useFloat) => {
    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    if (useFloat) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
    return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  };

  const sizeTarget = (g, target, width, height) => {
    if (target.width === width && target.height === height && target.complete) return true;
    const ok = allocateTargetStorage(target, width, height, g.floatTargets);
    if (ok) {
      target.width = width;
      target.height = height;
      target.complete = true;
      return true;
    }
    if (g.floatTargets) {
      g.floatTargets = false;
      g.range = 0.25;
      releaseBloomTargets(g);
      if (target === g.scene) {
        const fallbackOk = allocateTargetStorage(target, width, height, false);
        target.width = fallbackOk ? width : 0;
        target.height = fallbackOk ? height : 0;
        target.complete = fallbackOk;
        return fallbackOk;
      }
      return false;
    }
    target.width = 0;
    target.height = 0;
    target.complete = false;
    return false;
  };

  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = 1;
  probeCanvas.height = 1;
  const probe = probeCanvas.getContext("2d", { willReadFrequently: true });
  const reduceQuery =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  let reduce = reduceQuery?.matches ?? false;
  const colorCache = new Map();
  let cachedColorVar = "";
  let cachedAccent = FALLBACK_LINEAR_EMERALD;

  const updateResolvedAccent = (cssVar = settingsRef.current.colorVar) => {
    cachedColorVar = cssVar;
    const resolved = getComputedStyle(document.documentElement).getPropertyValue(cssVar).trim();
    const cacheKey = `${cssVar}:${resolved}`;
    if (colorCache.has(cacheKey)) {
      cachedAccent = colorCache.get(cacheKey);
      return cachedAccent;
    }
    let linear = FALLBACK_LINEAR_EMERALD;
    if (probe && resolved) {
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = resolved;
      probe.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
      if (a > 0) {
        linear = [
          Math.pow(r / a, 2.2),
          Math.pow(g / a, 2.2),
          Math.pow(b / a, 2.2),
        ];
      }
    }
    colorCache.set(cacheKey, linear);
    cachedAccent = linear;
    return cachedAccent;
  };

  updateResolvedAccent(settingsRef.current.colorVar);

  const rng = seeded(7919);
  const contacts = Array.from({ length: MAX_TARGETS }, () => ({ ...spawnTarget(rng, false), echoes: [] }));
  const cursor = { x: 0, y: 0, inside: false, echoes: [] };
  const pointer = { x: 0, y: 0, inside: false };
  const view = { width: 1, height: 1, ratio: 1 };
  const state = {
    time: 0,
    sweep: 0.9,
    swept: TAU,
    cycle: 0,
    intro: settingsRef.current.intro && !reduce ? 0 : 1,
    heat: 0,
    heatVelocity: 0,
    heatX: 0,
    heatY: 0,
  };
  const instances = new Float32Array(8 * 160);
  let raf = 0;
  let last = 0;
  let visible = true;
  let contextLost = false;
  let destroyed = false;

  const fit = (s) => (s.scale * Math.min(view.width, view.height)) / view.height;
  const camera = (s) => ({ distance: (2 * FOCAL) / fit(s), focal: FOCAL, tilt: s.tilt });
  const period = (s) => (s.mode === "pulse" ? 3.2 : 6.0);

  const toPlane = (s, x, y) => {
    const { distance, focal, tilt } = camera(s);
    const sx = (x - s.centerX * view.width) / view.height;
    const sy = (s.centerY * view.height - y) / view.height;
    const ct = Math.cos(tilt);
    const st = Math.sin(tilt);
    const dx = sx;
    const dy = focal * st + sy * ct;
    const dz = -focal * ct + sy * st;
    if (dz > -0.0001) return null;
    const ey = -distance * st;
    const ez = distance * ct;
    const t = -ez / dz;
    return [dx * t, ey + dy * t];
  };

  const advance = (s, dt) => {
    const step = dt * Math.abs(s.speed);
    const pulse = s.mode === "pulse";
    const span = pulse ? 1.15 : TAU;
    const delta = (step / period(s)) * span;
    const direction = s.speed < 0 && !pulse ? -1 : 1;
    const previous = state.sweep;
    state.swept += delta;

    const record = (contact) => {
      contact.echoes.unshift({ x: contact.x, y: contact.y, time: state.time });
      if (contact.echoes.length > HISTORY) contact.echoes.length = HISTORY;
    };

    const passed = (x, y) => {
      if (pulse) {
        const radius = Math.hypot(x, y);
        const from = previous;
        const to = previous + delta;
        return (radius > from && radius <= to) || (to > span && radius <= to - span);
      }
      const bearing = Math.atan2(x, y);
      const gap = (((direction * (bearing - previous)) % TAU) + TAU) % TAU;
      return gap > 0 && gap <= delta;
    };

    for (let i = 0; i < s.targets; i += 1) {
      const contact = contacts[i];
      contact.heading += contact.turn * step;
      contact.x += Math.sin(contact.heading) * contact.velocity * step;
      contact.y += Math.cos(contact.heading) * contact.velocity * step;
      if (Math.hypot(contact.x, contact.y) > 0.96) Object.assign(contact, spawnTarget(rng, true));
      if (passed(contact.x, contact.y)) record(contact);
    }
    if (cursor.inside && passed(cursor.x, cursor.y)) record(cursor);

    state.sweep += direction * delta;
    while (state.sweep >= span) {
      state.sweep -= span;
      state.cycle += 1;
    }
    while (state.sweep < 0) {
      state.sweep += span;
      state.cycle += 1;
    }
  };

  const buildSprites = (s) => {
    const unit = 2 / (fit(s) * view.height);
    const persist = (period(s) / Math.max(Math.abs(s.speed), 0.05)) * 1.1;
    let count = 0;
    const push = (x, y, radius, kind, intensity, core, angle) => {
      if (count * 8 + 8 > instances.length) return;
      instances.set([x, y, radius, kind, intensity, core, 0, angle], count * 8);
      count += 1;
    };
    const emit = (contact, strength) => {
      contact.echoes.forEach((echo, index) => {
        const age = state.time - echo.time;
        const fade = Math.exp(-age / persist) * (index === 0 ? 1 : 0.8);
        if (fade < 0.01) return;
        const angle = -Math.atan2(echo.x, echo.y);
        push(
          echo.x,
          echo.y,
          unit * (index === 0 ? 3.4 : 2.4),
          0,
          fade * strength * 2.2,
          index === 0 ? 1 : 0.3,
          angle,
        );
        if (index === 0 && age < 1.4) {
          const progress = age / 1.4;
          const eased = 1 - Math.pow(1 - progress, 3);
          push(echo.x, echo.y, unit * (4 + 26 * eased), 1, (1 - progress) * (1 - progress) * strength * 1.4, 0, 0);
        }
      });
    };
    for (let i = 0; i < s.targets; i += 1) emit(contacts[i], 1);
    emit(cursor, 1.2);
    return count;
  };

  const run = (entry, target, width, height) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.framebuffer : null);
    gl.viewport(0, 0, width, height);
    gl.useProgram(entry.program);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };

  const bindTexture = (entry, name, unit, texture) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(entry.uniforms[name], unit);
  };

  const setCamera = (entry, s) => {
    const u = entry.uniforms;
    const { distance, focal, tilt } = camera(s);
    gl.uniform2f(u.uResolution, canvas.width, canvas.height);
    gl.uniform2f(u.uCenter, s.centerX * canvas.width, (1 - s.centerY) * canvas.height);
    gl.uniform1f(u.uViewHeight, canvas.height);
    gl.uniform1f(u.uFocal, focal);
    gl.uniform1f(u.uDistance, distance);
    gl.uniform1f(u.uTilt, tilt);
  };

  const render = () => {
    if (destroyed || contextLost || !gpu || gl.isContextLost()) return;
    const g = gpu;
    const s = settingsRef.current;
    const accent = s.colorVar === cachedColorVar ? cachedAccent : updateResolvedAccent(s.colorVar);
    const presence = state.intro;
    if (!sizeTarget(g, g.scene, canvas.width, canvas.height)) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return;
    }

    const sceneRange = g.range;
    const sceneProgram = g.programs.scene;
    const u = sceneProgram.uniforms;
    gl.useProgram(sceneProgram.program);
    setCamera(sceneProgram, s);
    gl.uniform1f(u.uMode, s.mode === "pulse" ? 1 : 0);
    gl.uniform1f(u.uSweep, state.sweep);
    gl.uniform1f(u.uSwept, Math.min(state.swept, TAU + 1));
    gl.uniform1f(u.uDirection, s.speed < 0 && s.mode !== "pulse" ? -1 : 1);
    gl.uniform1f(u.uCycle, state.cycle);
    gl.uniform1f(u.uTrail, s.mode === "pulse" ? s.trail * 0.22 : s.trail * TAU * 0.5);
    gl.uniform1f(u.uRings, s.ringCount);
    gl.uniform1f(u.uSpokes, s.spokeCount);
    gl.uniform1f(u.uTicks, s.ticks ? 1 : 0);
    gl.uniform1f(u.uGrid, s.gridOpacity);
    gl.uniform1f(u.uLine, s.lineWidth * view.ratio);
    gl.uniform1f(u.uClutter, s.clutter * (s.lightMode ? 0.55 : 1));
    gl.uniform1f(u.uTime, state.time);
    gl.uniform3fv(u.uAccent, accent);
    gl.uniform3f(u.uHeat, state.heatX, state.heatY, state.heat);
    gl.uniform1f(u.uIntro, presence);
    gl.uniform1f(u.uRange, sceneRange);
    gl.uniform1f(u.uPixel, view.ratio);
    gl.bindVertexArray(g.quadVao);
    run(sceneProgram, g.scene, canvas.width, canvas.height);

    const count = buildSprites(s);
    if (count > 0) {
      const sprite = g.programs.sprite;
      gl.useProgram(sprite.program);
      setCamera(sprite, s);
      gl.uniform3fv(sprite.uniforms.uAccent, accent);
      gl.uniform1f(sprite.uniforms.uRange, sceneRange * Math.min(1, presence * 2));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.bindVertexArray(g.spriteVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.instanceBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, instances.subarray(0, count * 8), gl.DYNAMIC_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      gl.disable(gl.BLEND);
    }

    gl.bindVertexArray(g.quadVao);
    let bloomReady = Boolean(g.floatTargets && g.programs.down && g.programs.up && g.down.length && g.up.length);
    if (bloomReady) {
      let source = g.scene;
      for (let level = 0; level <= BLOOM_LEVELS; level += 1) {
        const target = g.down[level];
        const width = level === 0 ? Math.round(view.width / 2) : source.width >> 1;
        const height = level === 0 ? Math.round(view.height / 2) : source.height >> 1;
        if (!target || !sizeTarget(g, target, Math.max(1, width), Math.max(1, height))) {
          bloomReady = false;
          break;
        }
        gl.useProgram(g.programs.down.program);
        gl.uniform2f(g.programs.down.uniforms.uTexel, 1 / source.width, 1 / source.height);
        gl.uniform2f(g.programs.down.uniforms.uTarget, target.width, target.height);
        bindTexture(g.programs.down, "uSource", 0, source.texture);
        run(g.programs.down, target, target.width, target.height);
        source = target;
      }
      for (let level = BLOOM_LEVELS - 1; bloomReady && level >= 0; level -= 1) {
        const from = level === BLOOM_LEVELS - 1 ? g.down[BLOOM_LEVELS] : g.up[level + 1];
        const target = g.up[level];
        if (!from || !target || !sizeTarget(g, target, g.down[level].width, g.down[level].height)) {
          bloomReady = false;
          break;
        }
        gl.useProgram(g.programs.up.program);
        gl.uniform2f(g.programs.up.uniforms.uTexel, 1 / from.width, 1 / from.height);
        gl.uniform2f(g.programs.up.uniforms.uTarget, target.width, target.height);
        bindTexture(g.programs.up, "uSource", 0, from.texture);
        bindTexture(g.programs.up, "uBase", 1, g.down[level].texture);
        run(g.programs.up, target, target.width, target.height);
      }
    }

    const composite = g.programs.composite;
    const c = composite.uniforms;
    gl.useProgram(composite.program);
    gl.uniform2f(c.uResolution, canvas.width, canvas.height);
    gl.uniform1f(c.uExposure, (1.5 * s.brightness) / sceneRange);
    gl.uniform1f(c.uGlow, bloomReady ? s.glow : 0);
    gl.uniform1f(c.uGrain, s.grain);
    gl.uniform1f(c.uFade, s.fade);
    gl.uniform1f(c.uOpacity, s.opacity);
    gl.uniform1f(c.uTime, state.time % 1000);
    gl.uniform1f(c.uLightMode, s.lightMode ? 1 : 0);
    gl.uniform4f(c.uBackground, 0, 0, 0, 0);
    bindTexture(composite, "uScene", 0, g.scene.texture);
    bindTexture(composite, "uBloom", 1, bloomReady ? g.up[0].texture : g.scene.texture);
    run(composite, null, canvas.width, canvas.height);
  };

  const frame = (now) => {
    raf = 0;
    if (destroyed || contextLost || !visible || document.hidden) return;
    const s = settingsRef.current;
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
    last = now;
    const moving = !s.paused && !reduce;
    if (!s.intro || reduce) state.intro = 1;
    else if (state.intro < 1) state.intro = Math.min(1, state.intro + dt / INTRO_SECONDS);

    const plane = s.mouseInteraction && pointer.inside && !reduce ? toPlane(s, pointer.x, pointer.y) : null;
    cursor.inside = Boolean(plane) && Math.hypot(plane[0], plane[1]) < 0.98;
    if (plane) {
      cursor.x = plane[0];
      cursor.y = plane[1];
      state.heatX += (plane[0] - state.heatX) * (1 - Math.exp(-dt * 10));
      state.heatY += (plane[1] - state.heatY) * (1 - Math.exp(-dt * 10));
    }
    const goal = cursor.inside ? 1 : 0;
    state.heatVelocity += (120 * (goal - state.heat) - 19 * state.heatVelocity) * dt;
    state.heat = clamp(state.heat + state.heatVelocity * dt, 0, 1.2);
    if (moving) {
      state.time += dt;
      const ramp = 0.25 + 0.75 * clamp((state.intro - 0.35) / 0.65, 0, 1);
      advance(s, dt * ramp);
    }
    render();
    const settling = state.intro < 1 || state.heat > 0.001 || Math.abs(state.heatVelocity) > 0.001;
    if (moving || settling) raf = requestAnimationFrame(frame);
    else last = 0;
  };

  const wake = () => {
    if (!destroyed && !contextLost && !raf && visible && !document.hidden) {
      raf = requestAnimationFrame(frame);
    }
  };

  const resize = () => {
    if (destroyed || contextLost) return;
    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    const base = Math.min(window.devicePixelRatio || 1, 2);
    const longest = Math.max(width, height) * base;
    const ratio = longest > MAX_RENDER_DIM ? (base * MAX_RENDER_DIM) / longest : base;
    view.width = width;
    view.height = height;
    view.ratio = ratio;
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    render();
    wake();
  };

  const onPointerMove = (event) => {
    const s = settingsRef.current;
    if (!s.mouseInteraction || !visible || document.hidden || reduce || s.paused || contextLost) {
      return;
    }
    const rect = container.getBoundingClientRect();
    pointer.x = event.clientX - rect.left;
    pointer.y = event.clientY - rect.top;
    pointer.inside =
      pointer.x >= 0 && pointer.y >= 0 && pointer.x <= rect.width && pointer.y <= rect.height;
    wake();
  };

  const onPointerLeave = () => {
    const wasInside = pointer.inside;
    pointer.inside = false;
    if (wasInside && visible && !document.hidden && !reduce && !settingsRef.current.paused && !contextLost) {
      wake();
    }
  };

  const onVisibility = () => {
    last = 0;
    wake();
  };

  const onReduceMotionChange = (event) => {
    reduce = Boolean(event.matches);
    if (reduce) {
      state.intro = 1;
      pointer.inside = false;
      cursor.inside = false;
      state.heat = 0;
      state.heatVelocity = 0;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      last = 0;
      render();
    } else {
      last = 0;
      wake();
    }
  };

  const onContextLost = (event) => {
    event.preventDefault();
    contextLost = true;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    last = 0;
  };

  const onContextRestored = () => {
    if (destroyed) return;
    contextLost = false;
    gpu = initGpuResources();
    if (!gpu) return;
    last = 0;
    resize();
  };

  const themeObserver =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          updateResolvedAccent(settingsRef.current.colorVar);
          if (!raf && visible && !document.hidden && !contextLost) render();
        })
      : null;
  themeObserver?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme"],
  });

  if (reduceQuery) {
    if (typeof reduceQuery.addEventListener === "function") {
      reduceQuery.addEventListener("change", onReduceMotionChange);
    } else if (typeof reduceQuery.addListener === "function") {
      reduceQuery.addListener(onReduceMotionChange);
    }
  }

  canvas.addEventListener("webglcontextlost", onContextLost);
  canvas.addEventListener("webglcontextrestored", onContextRestored);

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  const intersection = new IntersectionObserver((entries) => {
    visible = entries.some((entry) => entry.isIntersecting);
    if (visible) {
      last = 0;
      wake();
    }
  });
  intersection.observe(container);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  document.documentElement.addEventListener("pointerleave", onPointerLeave);
  document.addEventListener("visibilitychange", onVisibility);
  // Pre-warm sweep echoes so targets & phosphor trail glow immediately on mount.
  for (let i = 0; i < 45; i += 1) {
    state.time += 0.05;
    advance(settingsRef.current, 0.05);
  }
  resize();

  return {
    refresh() {
      if (destroyed || contextLost) return;
      if (!raf) render();
      wake();
    },
    destroy() {
      destroyed = true;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      themeObserver?.disconnect();
      if (reduceQuery) {
        if (typeof reduceQuery.removeEventListener === "function") {
          reduceQuery.removeEventListener("change", onReduceMotionChange);
        } else if (typeof reduceQuery.removeListener === "function") {
          reduceQuery.removeListener(onReduceMotionChange);
        }
      }
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      resizeObserver.disconnect();
      intersection.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("visibilitychange", onVisibility);
      if (gpu && !gl.isContextLost()) {
        for (const target of [gpu.scene, ...gpu.down, ...gpu.up]) releaseTarget(target);
        for (const entry of Object.values(gpu.programs)) {
          if (entry) gl.deleteProgram(entry.program);
        }
        gl.deleteBuffer(gpu.quadBuffer);
        gl.deleteBuffer(gpu.cornerBuffer);
        gl.deleteBuffer(gpu.instanceBuffer);
        gl.deleteVertexArray(gpu.quadVao);
        gl.deleteVertexArray(gpu.spriteVao);
      }
      gpu = null;
    },
  };
}
