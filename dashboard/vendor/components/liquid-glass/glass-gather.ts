// glass-gather — the page leans in towards a point, lets go, and a ripple runs out of it.
//
// What arrives on a page nobody pressed (a toast) is met by the page itself: for a third of a
// second the page around the place it lands is drawn in towards that place, softening in a ring
// around it; then it lets go, and one crest runs outwards and leaves the page flat again.
//
//   const stop = gatherPage({ x, y })   // a point of the viewport, CSS px
//   stop?.()                            // the page is let go at once (the picture has gone stale)
//
// A page that is waiting on something it was asked for (a route that is loading) leans in for as
// long as that takes, and its caller keeps the time: `leanPage` is the lean alone, and the ripple
// only when its caller runs one.
//
// Ported from GlimmScope, the page effect of glimm (glimm.dev, MIT, Noman Ijaz). Taken from it,
// with its numbers:
//   · the gather: every point reads the page further out, `d × gather × 0.16 × e^(−dist / 0.45 span)`,
//     so what is around the point is drawn in towards it and the point itself stays where it is;
//   · the haze: a ring of blur around the point (16 readings on a golden-angle spiral, at the mip
//     level that fits their radius), none on the point itself;
//   · the ripple: a crest that pushes the page on by 22 px and a trough 2.6 widths behind it that
//     pulls it back by 8, a blur heaviest just behind the crest, and a hairline of colour either
//     side of it;
//   · the curves: the lean comes as ease(p) × p, it lets go as (1 − t / 220 ms)², the crest runs
//     as 1 − (1 − k)^2.4 and fades as (1 − k)^1.2.
// What is different, and why:
//   · glimm moves the page itself, drawn into a canvas by the browser (HTML-in-Canvas, Chrome 157
//     and later). This moves a picture of it, painted by dom-snapshot, which every browser with
//     WebGL2 can do. The picture is of the field alone and is taken once, when the lean begins
//     (again every 120 ms only while something in it moves by itself);
//   · a painting of the page is not the page: it has no shadows and its text is set by a canvas.
//     So the field shows only where it moves the page by a fifth of a pixel or more, and is
//     clear everywhere else and before and after: the page under it is never swapped for it;
//   · glimm's crest is a band that crosses a box with the new view behind it. Nothing changes
//     behind this one: it is a ring that leaves the point, and it carries no colour of its own
//     (glass in this kit draws no light of its own, and neither does what comes with it);
//   · the lean lasts 360 ms, not 620: a toast must not be kept waiting.
// It runs on the engine's frame (`engine.drive`), in one WebGL2 context of its own, made on the
// first gather. Nothing happens under reduced motion, or without WebGL2.
// COPY THIS FILE VERBATIM. MIT — https://github.com/bilalgursen/liquid-glass

import { drawDom } from './dom-snapshot'
import { clamp, getGlassEngine, surfaceColorOf } from './engine'

/**
 * The lean and the ripple. `span` is the length the field is measured by, in CSS px (glimm: the
 * shorter side of its box): the lean is strongest 0.45 × span from the point and the field ends
 * `reach` × span from it, where the page is no longer moved. `in` is how long the page leans in,
 * `release` how long it takes to let go, `run` how long the crest takes to reach the end of the
 * field (all ms). `peek` is where the crest starts, as a share of the reach, and `tight` how
 * narrow it is (its half-width is half the reach over the root of it).
 * How hard the page moves: `pull` is the share of its distance from the point a place is read
 * further out by, at the point itself, and `falloff` the share of the span over which that fades
 * to 1/e; `haze` is the blur of the ring around the point (a toast asks for a wider one of its
 * own, `haze` in the options), `crest` and `trough` how far the
 * ripple pushes the page on and pulls it back, `wake` the blur behind the crest and `split` how
 * far apart the colours are read at it (all CSS px on a span of 600 or more, less on a shorter one).
 * Read as each gather begins (the times on every frame), so /toast-lab can tune them.
 */
export const GATHER = {
  span: 420,
  reach: 1.15,
  in: 360,
  release: 220,
  run: 1100,
  ramp: 140,
  ringIn: 120,
  peek: 0.08,
  tight: 28,
  pull: 0.16,
  falloff: 0.45,
  haze: 16,
  crest: 22,
  trough: 8,
  wake: 14,
  split: 2,
}

/**
 * A field with something in it that moves by itself (a marquee, an animation that is running) is
 * pictured again this often while the page is held (ms), as often as glass reads a page again
 * behind it: the picture would otherwise stand still over what moves under it. A field that is
 * still is pictured once: a picture of the page is the most a frame can cost.
 */
const RETAKE = 120

const VERTEX = `#version 300 es
in vec2 aPos;
out vec2 vUV;
void main() {
  vUV = aPos * 0.5 + 0.5;
  vUV.y = 1.0 - vUV.y;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`

// (No backticks in here, not even in a comment: this is a template string.)
const FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUV;
out vec4 outColor;
uniform sampler2D uPage;
uniform vec2  uRes;     // the field, CSS px
uniform float uDpr;
uniform vec2  uO;       // the point, CSS px from the field's top left
uniform float uSpan;    // the length the lean is measured by, CSS px
uniform float uReach;   // where the field ends, CSS px from the point
uniform float uScale;   // 0..1, how hard the page moves, by the span
uniform float uGather;  // 0..1, pull towards the point (a lean its caller drives: up to 2)
uniform float uHaze;    // 0..1, how much the gather softens
uniform float uFront;   // the crest, CSS px from the point
uniform float uWidth;   // crest half-width, CSS px
uniform float uRing;    // 0..1, ripple strength (fades as it travels)
uniform vec2  uLean;    // the pull at the point, and the share of the span it fades over
uniform vec4  uWave;    // the haze, the crest, the trough and the wake, CSS px
uniform float uSplit;   // how far apart the colours are read at the crest, CSS px
uniform vec4  uKeep;    // what is left as it is: its centre and its half size, CSS px (no size: nothing is)
uniform float uKeepR;   // its corner radius, CSS px
uniform float uKeepSoft; // how far in from its edge the picture fades out, CSS px (0: at the edge)

vec4 page(vec2 p, float lod) {
  return textureLod(uPage, clamp(p / uRes, vec2(0.0), vec2(1.0)), lod);
}

vec4 soft(vec2 p, float r) {
  if (r < 0.4) return page(p, 0.0);
  float lod = max(0.0, log2(r * uDpr / 5.0));
  vec4 acc = page(p, lod);
  for (int i = 1; i < 16; i++) {
    float fi = float(i);
    float a = fi * 2.39996;
    acc += page(p + vec2(cos(a), sin(a)) * sqrt(fi / 16.0) * r, lod);
  }
  return acc / 16.0;
}

void main() {
  vec2 px = vUV * uRes;
  vec2 d = px - uO;
  float dist = length(d);
  vec2 dir = dist > 0.001 ? d / dist : vec2(0.0);
  // The field ends where nothing is moved any more: past it the page itself shows.
  float within = 1.0 - smoothstep(0.6 * uReach, uReach, dist);

  // Gather: read further out near the point, so the page there is drawn in towards it. The
  // softening rings it: the point is where something is about to stand, and the blur comes in around it.
  float near = exp(-dist / (uLean.y * uSpan));
  vec2 move = d * uGather * uLean.x * near;
  float blur = uHaze * uWave.x * uScale * near * near * smoothstep(48.0, 48.0 + 0.22 * uSpan, dist);

  // The crest pushes the page on as it passes and a weaker trough behind it pulls back, so the
  // surface ripples and springs flat. It runs out of the point, every way alike.
  float u = (dist - uFront) / uWidth;
  float crest = exp(-u * u);
  float trough = exp(-pow(abs((u + 2.6) / 1.4), 2.0));
  move -= dir * (crest * uWave.y - trough * uWave.z) * uRing * uScale;
  // Heaviest just behind the crest, easing out ahead of it and over a longer run behind.
  blur += uWave.w * uScale * uRing * exp(-pow(abs((u * 0.5 + 0.2) / 0.9), 2.0));

  move *= within;
  blur *= within;

  // The picture shows only where it differs from the page under it.
  float shown = smoothstep(0.2, 1.2, length(move) + blur);
  // What was pressed is left as it is, live: the page leans in around it.
  if (uKeep.z > 0.0) {
    vec2 q = abs(px - uKeep.xy) - uKeep.zw + uKeepR;
    // (A box of room around what was pressed lets the picture go softly, over its room: light
    // that reaches past the glass, a lit thumb's halo, fades there and is not cut off on a line.)
    shown *= smoothstep(-0.5 - uKeepSoft, 0.5, length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uKeepR);
  }
  // Where it does not show, the picture is not read at all. (Only this: the lines above stay as
  // they are written. Keeping the ripple's own lines for when a ripple runs would spare three
  // exponentials a pixel, and the compiler then rounds one value in two million another way.)
  if (shown <= 0.0) {
    outColor = vec4(0.0);
    return;
  }

  vec2 sp = px + move;
  vec4 col = soft(sp, blur);

  // A hairline of colour either side of the crest, as soft as the page around it.
  float split = crest * uRing * uSplit * uScale * within;
  if (split > 0.3) {
    float lod = max(0.0, log2(blur * uDpr / 5.0));
    col.r = page(sp + dir * split, lod).r;
    col.b = page(sp - dir * split, lod).b;
  }

  outColor = vec4(col.rgb * shown, shown);
}`

/**
 * How far from the point a lean can show at all (CSS px): 0 when it shows nowhere, `reach` when
 * that is not known to be less. The picture is drawn only where it moves the page by a fifth of
 * a pixel or more (`shown` in FRAGMENT), and without a ripple a place `dist` from the point is
 * moved by `dist × a × e^(−dist / l)` and softened by `b × e^(−2 dist / l)` at most, and not
 * softened at all within 48 px of the point (`a`: the gather times its pull, `b`: the haze in px,
 * `l`: the length the lean fades over). Both fall from `l` on, so past the distance where their
 * sum is under a fifth of a pixel nothing shows, and the GPU is not asked for it: a lean that has
 * only begun (a slide that has just been taken) costs no frame of the whole field.
 */
const SHOWS = 0.19
function shownWithin(a: number, b: number, l: number, reach: number): number {
  const most = (dist: number) => dist * a * Math.exp(-dist / l) + b * Math.exp((-2 * dist) / l)
  // Nowhere: the pull is strongest `l` from the point, the haze where it begins.
  if ((a * l) / Math.E + b * Math.exp(-96 / l) < SHOWS) return 0
  if (most(reach) >= SHOWS) return reach
  let lo = Math.min(l, reach)
  if (most(lo) < SHOWS) return lo
  let hi = reach
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2
    if (most(mid) >= SHOWS) lo = mid
    else hi = mid
  }
  return hi
}

type Field = {
  canvas: HTMLCanvasElement
  gl: WebGL2RenderingContext
  at: Record<string, WebGLUniformLocation | null>
  tex: WebGLTexture | null
  /** The size the texture's storage was made for. */
  tw: number
  th: number
  picture: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
}

let field: Field | null | undefined

/** The one field of the page: its canvas, its context and its program, made on the first gather. `null`: no WebGL2. */
function fieldOf(): Field | null {
  if (field !== undefined) return field
  field = null
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false })
  const picture = document.createElement('canvas')
  const ctx = picture.getContext('2d')
  if (!gl || !ctx) return null
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    return shader
  }
  const vs = compile(gl.VERTEX_SHADER, VERTEX)
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT)
  const program = gl.createProgram()
  if (!vs || !fs || !program) return null
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    for (const s of [vs, fs]) if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.warn('[liquid-glass] gather shader failed to compile', gl.getShaderInfoLog(s))
    return null
  }
  gl.useProgram(program)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  const attr = gl.getAttribLocation(program, 'aPos')
  gl.enableVertexAttribArray(attr)
  gl.vertexAttribPointer(attr, 2, gl.FLOAT, false, 0, 0)
  gl.uniform1i(gl.getUniformLocation(program, 'uPage'), 0)
  const at: Field['at'] = {}
  for (const name of ['uRes', 'uDpr', 'uO', 'uSpan', 'uReach', 'uScale', 'uGather', 'uHaze', 'uFront', 'uWidth', 'uRing', 'uLean', 'uWave', 'uSplit', 'uKeep', 'uKeepR', 'uKeepSoft']) at[name] = gl.getUniformLocation(program, name)
  // Over the page and under everything that opens over it; it takes no press, and no glass pictures it.
  canvas.setAttribute('aria-hidden', 'true')
  canvas.setAttribute('data-glass-skip', '')
  canvas.setAttribute('data-glass-gather', '')
  canvas.style.cssText = 'position:fixed;z-index:2147482999;pointer-events:none;margin:0'
  // A context the GPU took back draws nothing, and gets no second try.
  canvas.addEventListener('webglcontextlost', () => {
    running?.end()
    field = null
  })
  field = { canvas, gl, at, tex: null, tw: 0, th: 0, picture, ctx }
  return field
}

type Run = { end: () => void; gather: number }
/** The gather that is on the page now. */
let running: Run | null = null

const ease = (t: number) => t * t * (3 - 2 * t)

export type GatherOptions = {
  /** The length the field is measured by, in CSS px (default 420): the page leans most 0.45 × this from the point, and is left alone past 1.15 × this. */
  span?: number
  /** Elements left out of the picture of the page, with everything inside them (what is arriving, and what it arrives in). `data-glass-skip` already is. */
  skip?: (element: Element) => boolean
  /** An element left as it is, live, with the page leaning in around it: what was pressed, when it draws itself (glass is in no picture of the page). It is followed where it goes and as it changes size. */
  keep?: Element
  /**
   * How far in from `keep`'s edge the picture of the page fades out, in CSS px (default 0: it ends
   * at the edge). For a `keep` that is a box of empty room around the glass: what the glass casts
   * into that room (a shadow, the halo of a lit thumb) then fades towards the box's edge, where
   * the picture would cut it off on a line. Never more than the room: the picture would lie over the glass.
   */
  soft?: number
  /** A line of the viewport the field does not reach above (CSS px from its top): what runs by itself up there (a marquee) is left out of the picture, and is not covered by it. */
  above?: number
  /** The blur of the ring around the point, in CSS px (default `GATHER.haze`): a toast asks for a wider one. */
  haze?: number
}

/** Where the page is, one frame of it: how far in, how soft the ring around the point is, where the crest is (CSS px from the point) and how strong. */
type Frame = { gather: number; haze: number; front: number; ring: number }

/**
 * The field over the page, for one run: `frame` says where the page is `t` ms in (`from` is how
 * far in the run before this one had it, `reach` where the field ends), and `null` when it has
 * finished. `fixed` says the picture is not to be taken again. One run at a time: a second one
 * takes over from the first. `null` when nothing was started (reduced motion, no WebGL2, a hidden page).
 */
function play(
  point: { x: number; y: number },
  options: GatherOptions,
  frame: (t: number, from: number, reach: number) => Frame | null,
  fixed?: () => boolean,
): { end: () => void; canvas: HTMLCanvasElement } | null {
  if (!canGather()) return null
  const engine = getGlassEngine()
  const f = fieldOf()
  if (!engine || !f) return null
  const { canvas, gl, at, picture, ctx } = f

  const span = Math.max(120, options.span ?? GATHER.span)
  const reach = span * GATHER.reach
  // The field: as far as the page is moved, and no further than the viewport.
  const left = Math.max(0, Math.floor(point.x - reach))
  const top = Math.max(0, Math.ceil(options.above ?? 0), Math.floor(point.y - reach))
  const right = Math.min(innerWidth, Math.ceil(point.x + reach))
  const bottom = Math.min(innerHeight, Math.ceil(point.y + reach))
  const w = right - left
  const h = bottom - top
  if (w < 8 || h < 8) return null
  const dpr = Math.min(2, devicePixelRatio || 1)

  // The page takes over from where the last gather had it.
  const from = running?.gather ?? 0
  running?.end()

  // A picture of the page, the field alone, as it is now.
  const skip = (el: Element) => el.hasAttribute('data-glass-skip') || !!options.skip?.(el)
  /** An icon or an image was not ready when the picture was taken, and has loaded since. */
  let stale = false
  const take = () => {
    stale = false
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = surfaceColorOf(document.body)
    ctx.fillRect(0, 0, w, h)
    drawDom(ctx, document.body, { origin: { left, top }, region: { left, top, right, bottom }, skip, onStale: () => void (stale = true) })
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, picture)
    gl.generateMipmap(gl.TEXTURE_2D)
  }
  // Whether something in the field moves by itself right now: an animation or a transition that
  // is running, on an element that is in the picture and reaches the field.
  const moving = () =>
    document.getAnimations().some((animation) => {
      if (animation.playState !== 'running') return false
      const target = (animation.effect as KeyframeEffect | null)?.target
      if (!target) return false
      for (let el: Element | null = target; el; el = el.parentElement) if (skip(el)) return false
      const box = target.getBoundingClientRect()
      return box.width > 0 && box.height > 0 && box.right > left && box.left < right && box.bottom > top && box.top < bottom
    })
  picture.width = Math.round(w * dpr)
  picture.height = Math.round(h * dpr)
  canvas.width = picture.width
  canvas.height = picture.height
  canvas.style.left = `${left}px`
  canvas.style.top = `${top}px`
  canvas.style.width = `${w}px`
  canvas.style.height = `${h}px`
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.activeTexture(gl.TEXTURE0)
  // Storage is made once for a size, with every mip level (the haze reads them), and written in place.
  if (!f.tex || f.tw !== picture.width || f.th !== picture.height) {
    if (f.tex) gl.deleteTexture(f.tex)
    f.tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, f.tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(picture.width, picture.height))) + 1, gl.RGBA8, picture.width, picture.height)
    f.tw = picture.width
    f.th = picture.height
  } else gl.bindTexture(gl.TEXTURE_2D, f.tex)
  take()
  let takenAt = performance.now()

  const scale = clamp(span / 600, 0.25, 1)
  const width = (0.5 * reach) / Math.sqrt(GATHER.tight)
  gl.uniform2f(at.uRes, w, h)
  gl.uniform1f(at.uDpr, dpr)
  gl.uniform2f(at.uO, point.x - left, point.y - top)
  gl.uniform1f(at.uSpan, span)
  gl.uniform1f(at.uReach, reach)
  gl.uniform1f(at.uScale, scale)
  gl.uniform1f(at.uWidth, width)
  // (Kept as they were sent: what the field can show is worked out from them, see `shownWithin`.)
  const pull = GATHER.pull
  const fades = GATHER.falloff * span
  const hazePx = (options.haze ?? GATHER.haze) * scale
  gl.uniform2f(at.uLean, pull, GATHER.falloff)
  gl.uniform4f(at.uWave, options.haze ?? GATHER.haze, GATHER.crest, GATHER.trough, GATHER.wake)
  gl.uniform1f(at.uSplit, GATHER.split)
  // What is left as it is, is followed for as long as the picture is taken: a button that was
  // pressed changes its size as its label does (GlassActionButton), and the page must not cover it.
  const keepRadius = options.keep ? parseFloat(getComputedStyle(options.keep).borderTopLeftRadius) || 0 : 0
  const keepSoft = Math.max(0, options.soft ?? 0)
  let keptAt = ''
  const keepWhere = () => {
    const kept = options.keep?.getBoundingClientRect()
    const where = kept ? `${kept.left},${kept.top},${kept.width},${kept.height}` : ''
    if (!kept || where === keptAt) return
    keptAt = where
    gl.uniform4f(at.uKeep, kept.left + kept.width / 2 - left, kept.top + kept.height / 2 - top, kept.width / 2, kept.height / 2)
    gl.uniform1f(at.uKeepR, Math.min(kept.width / 2, kept.height / 2, keepRadius))
    // Its room is as much smaller as it is drawn smaller (a slide that goes in with the page).
    const drawn = options.keep instanceof HTMLElement && options.keep.offsetWidth ? kept.width / options.keep.offsetWidth : 1
    gl.uniform1f(at.uKeepSoft, keepSoft * drawn)
  }
  gl.uniform4f(at.uKeep, 0, 0, 0, 0)
  gl.uniform1f(at.uKeepR, 0)
  gl.uniform1f(at.uKeepSoft, 0)
  keepWhere()

  // On the clock, not on the engine's count of frames (which never takes a frame for longer than
  // a thirtieth of a second): what arrives is timed by CSS, and the two keep step on a slow frame.
  const began = performance.now()
  let ended = false
  let release = () => {}
  const end = () => {
    if (ended) return
    ended = true
    release()
    removeEventListener('scroll', scrolled, { capture: true })
    removeEventListener('resize', end)
    canvas.remove()
    if (running === run) running = null
  }
  // (Once the picture is fixed the page under it is changing, and may scroll as it does: its caller ends it.)
  const scrolled = () => {
    if (!fixed?.()) end()
  }
  const run: Run = { end, gather: from }
  running = run
  /** The canvas is clear: nothing has been drawn into it since it was cleared. */
  let blank = true

  const step = () => {
    if (ended) return false
    const now = performance.now()
    if (!fixed?.()) {
      // What was missing from the picture has loaded (an icon drawn for the first time): it is taken again.
      if (stale) take()
      // Something in the field moves by itself: the picture is taken again, RETAKE ms apart.
      else if (now - takenAt >= RETAKE) {
        takenAt = now
        if (moving()) take()
      }
    }
    if (options.keep?.isConnected && !fixed?.()) keepWhere()
    const page = frame(now - began, from, reach)
    if (!page) {
      end()
      return false
    }
    run.gather = page.gather
    // How far out of the point this frame can show anything: all of the field while a ripple runs.
    const far = page.ring > 0 ? reach : shownWithin(Math.abs(page.gather) * pull, Math.abs(page.haze) * hazePx, fades, reach)
    if (far <= 0) {
      // Nothing of it shows: the canvas is cleared once, and left alone until something does.
      if (!blank) {
        blank = true
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
      }
      return true
    }
    blank = false
    gl.uniform1f(at.uGather, page.gather)
    gl.uniform1f(at.uHaze, page.haze)
    gl.uniform1f(at.uFront, page.front)
    gl.uniform1f(at.uRing, page.ring)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    // Only as far as it shows (a px to spare): past that every pixel would come out empty.
    const x0 = Math.max(0, Math.floor((point.x - left - far - 1) * dpr))
    const x1 = Math.min(canvas.width, Math.ceil((point.x - left + far + 1) * dpr))
    const y0 = Math.max(0, Math.floor((point.y - top - far - 1) * dpr))
    const y1 = Math.min(canvas.height, Math.ceil((point.y - top + far + 1) * dpr))
    const part = x1 - x0 < canvas.width || y1 - y0 < canvas.height
    if (part) {
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(x0, canvas.height - y1, Math.max(0, x1 - x0), Math.max(0, y1 - y0))
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    if (part) gl.disable(gl.SCISSOR_TEST)
    return true
  }
  // The picture is of the page where it was: a scroll or a new size ends it.
  addEventListener('scroll', scrolled, { capture: true, passive: true })
  addEventListener('resize', end)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  document.body.appendChild(canvas)
  release = engine.drive(step)
  return { end, canvas }
}

/** Whether the page can be gathered here and now: not under reduced motion, not on a hidden page, and with WebGL2. */
export function canGather() {
  if (typeof window === 'undefined' || document.hidden) return false
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return false
  return !!getGlassEngine() && !!fieldOf()
}

/**
 * Gathers the page towards a point of the viewport (CSS px), then lets it go. One gather at a
 * time: a second one takes over from the first where the first had the page. Returns what ends
 * it at once, or `null` when nothing was started (reduced motion, no WebGL2, a hidden page).
 */
export function gatherPage(point: { x: number; y: number }, options: GatherOptions = {}): (() => void) | null {
  /** How far in the page was when it was let go. */
  let top0 = 1
  const run = play(point, options, (t, from, reach) => {
    if (t < GATHER.in) {
      const pull = t / GATHER.in
      top0 = from + (1 - from) * ease(pull) * pull
      return { gather: top0, haze: top0, front: 0, ring: 0 }
    }
    const since = t - GATHER.in
    const k = clamp(since / GATHER.run)
    if (k >= 1) return null
    const gather = top0 * Math.max(0, 1 - since / GATHER.release) ** 2
    const front = (GATHER.peek + (1 - GATHER.peek) * (1 - (1 - k) ** 2.4)) * reach
    const ring = (1 - k) ** 1.2 * ease(clamp(since / GATHER.ramp)) * ease(clamp(since / GATHER.ringIn))
    return { gather, haze: gather, front, ring }
  })
  return run && run.end
}

/**
 * What a lean makes the first time it is asked for, made ahead of it while nothing moves: the
 * field's context and program, the storage of its picture, and one picture of the page (which
 * also reads the page's fonts and icons for the first time). Nothing is put on the page: the
 * field is taken away again in the same task. A lean that begins later takes its own picture as
 * always: this one is thrown away. Nothing happens while a gather is on the page.
 */
export function warmLean(point: { x: number; y: number }, options: GatherOptions = {}): void {
  if (running) return
  play(point, options, () => null)?.end()
}

/** The furthest a lean goes: twice the gather's own. Past 1 the page is drawn in harder than a gather draws it (a blow, before it is let go). */
const DEEPEST = 2

export type PageLean = {
  /**
   * How far in the page is, and how soft the ring around the point is (0 to 1; as far as the page
   * is in, when left out). 1 is as far as a gather takes the page; up to 2 is further in still.
   */
  lean: (gather: number, haze?: number) => void
  /**
   * The crest of the ripple, on its caller's clock: how far out of the point it is, as a share of
   * the field (0 to 1), and how strong (0: none; 1: a gather's own).
   */
  ripple: (along: number, strength: number) => void
  /** The picture is not taken again from here on: the page under it is about to change. */
  still: () => void
  /** The field is taken away at once. */
  end: () => void
  /** The field itself, for a caller that has to place it among layers of its own (a view transition). */
  canvas: HTMLCanvasElement
}

/**
 * The lean alone, for as long as its caller says and as far: for a page that waits on something
 * it was asked for, where the caller keeps the time (on the engine's frame, as this draws there).
 * No ripple follows it unless its caller runs one (`ripple`). It starts flat, and ends on a scroll
 * or a new size as a gather does.
 */
export function leanPage(point: { x: number; y: number }, options: GatherOptions = {}): PageLean | null {
  let gather = 0
  let haze = 0
  let front = 0
  let ring = 0
  let fixed = false
  const run = play(
    point,
    options,
    (_t, _from, reach) => ({ gather, haze, front: front * reach, ring }),
    () => fixed,
  )
  return (
    run && {
      lean: (to, soft = to) => {
        gather = clamp(to, 0, DEEPEST)
        haze = clamp(soft)
      },
      ripple: (along, strength) => {
        front = clamp(along)
        ring = clamp(strength, 0, DEEPEST)
      },
      still: () => void (fixed = true),
      end: run.end,
      canvas: run.canvas,
    }
  )
}
