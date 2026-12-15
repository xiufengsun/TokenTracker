// glass-sweep — a page turns behind a wave of colour.
//
// For the one moment a page is asked for something and becomes another (a slide that opens the
// next step, a button that signs in): when the work is done a wave of colour gathers where it
// will leave from, drawing the page a little towards it, and crosses the screen, bending and
// blurring the page as it passes, and the new page is there behind it. It is a moment, not a
// habit: one place in an app, not every link.
//
// What crosses the screen is Jakub Antalik's Distortion Waves, written up above `waveOf` below,
// and its way in is his too (see AT_ONCE). Where there is no WebGL2 a band plays in its place:
// glimm's band, which came first and is described from here on, with a way in of its own: the
// page leans in while the work runs and is struck further in when it is done. The wave keeps
// that lean and that blow only for a page a slide has already pulled in (`pullPage`). Neither is
// a choice a caller makes; `from`, `colors` and everything a caller passes are the same.
//
//   sweepPage({ ...sweepFrom(button), work, change })   // false: nothing plays, turn the page yourself
//   sweepPage({ ...sweepFrom(button), work, change, from: 'left', colors: ['#18c8ff', '#2f6bff', '#5b3dff', '#19e0c4'] })
//   const stop = pullPage(slider)                       // a slide: the page leans in as it is pulled
//   sweepPage({ ...sweepFrom(button), work, change, tune: { gather: 620, soft: 1.2 } })   // a turn with numbers of its own
//
// `work` is what the page waits on (a route that loads, a request) and `change` what turns it (a
// navigation, a state update flushed at once). `from` is where the band comes from and `colors`
// four colours of your own, from the back of the band's wake to its front (deep, vivid, light,
// pale); both default to `SWEEP`'s. `tune` is any of `SWEEP`'s numbers, for
// that call alone.
//
// Ported from glimm (glimm.dev, MIT, Noman Ijaz): the "Upgrade to Pro" demo on its front page, the
// one captioned "Click button". Taken from it, with its numbers:
//   · the band (FS in its core/shader.ts): a Gaussian crest, exp(−d² × 28), whose ends trail its
//     middle by 0.12 of the screen, coloured by a cosine palette read across a made-up slope of the
//     crest, with a short wake and a faint halo; the demo's palette (cyan, blue, indigo, purple);
//   · the reveal (playMaskedSweep): the View Transitions API holds a picture of the old page in
//     front of the new one, the browser's own cross-fade is turned off, and the old picture is cut
//     to what is still ahead of the band, on a polygon that follows the band's front. The band is
//     a layer of the transition of its own, so it keeps being drawn. A press, a scroll or a key
//     ends the transition at once, and the press goes on to what was under it;
//   · the timing (GlimmScope): while the work runs the page leans in to 0.32 of the way over
//     620 ms and the band peeks in at the top; when the work is done the lean snaps in fully
//     (440 ms for the whole way); then the page is let go over 220 ms as the band runs, 2700 ms
//     to the end of its travel, along 1 − (1 − k)^2.4, fading as (1 − k)^1.2.
// What is different, and why:
//   · the lean. glimm bends the page itself, drawn into a canvas by the browser (HTML-in-Canvas,
//     Chrome 157 and later). This leans a picture of it, `leanPage` of the kit, which every
//     browser with WebGL2 can do. The slide is left out of it and stays live: it is glass, and
//     glass is in no picture of the page;
//   · glimm's ripple under the band (the page pushed on as the crest passes) is not here: the two
//     pages are the transition's own pictures, and a picture the browser holds cannot be bent.
//     What the lean's own picture can do is done instead, so that the page does not stand still
//     between the slide and the band: it goes on leaning in while it waits (`hold`), is struck
//     further in when the work is done (`strike`, in a share of `snap`), and as the band comes a
//     crest leaves the slide through the old page (`ripple`): the kit's own ripple, the one a
//     toast lands with, on this file's clock;
//   · the band crosses a whole screen, so the shader has lost its span and its feather. Where it
//     comes from is `SWEEP.from`: a side of the screen, or the place that was pressed, which it
//     leaves as a ring, from under what was pressed: the band is drawn around that one and it
//     stays in front, a layer of the transition of its own, until the ring has left it behind. Its colours can be four of your own (`SWEEP.colors`) in place of the
//     palette, and it can leave its colour on the edges of the screen where it has passed
//     (`SWEEP.edge`). The ring and the edges are after the "Center" wave of libraries.dev/waves
//     (Jakub Antalik), from recording it frame by frame and measuring the frames: a thin pale
//     line at the front, the brightest colour right behind it, a wake that deepens and thins out
//     towards where it came from, a faint dark haze ahead, specks of light in the wake, and on
//     the edges a colour that arrives pale, turns vivid, deepens and goes (`SWEEP.wake`, `line`,
//     `dots`). None of its code is here, and its lens, which bends and blurs the page along the
//     ring, is not either, for the reason above. All of it is tried out in /sweep-lab;
//   · the transition ends as soon as the band's front has left the screen (glimm holds it until
//     the band has faded), so the new page takes presses a second sooner. The lean ends with it,
//     however far in the page still is: it is a picture of the old page, and nothing of that page
//     is on the screen by then;
//   · the numbers (`SWEEP`) have been tuned by hand in /sweep-lab since: a page that leans in all
//     the way and is let go slowly, and a wider, brighter band whose ends trail further.
//   · glimm's "Toggle the theme" demo is the same scope with `anticipate`: no work to wait on, the
//     page leans in all the way, softening as it goes, and the band comes up to full strength
//     with it. Here that is a `hold` no less than `strike` (nothing is left for a blow). Two
//     more things of glimm's page shader are numbers here, off by default, for a turn like that
//     one: its dissolve (old and new meet over 1.2 half-widths of the band either side of the
//     crest, not on a line: `SWEEP.soft`), which here is a mask on the transition's old picture,
//     a small picture of the band's own curve moved with the band, since a clip cannot be soft;
//     and its dim (the page away from the point darkens by 0.09 while it gathers:
//     `SWEEP.dusk`), which the band's canvas draws;
//   · where glimm lets go of the band's width past the end of its curve at once (`step`), this
//     does it over a quarter of the screen: a band centred on something near a side of a tall
//     screen changed its width along a line;
//   · glimm leans the page in towards what was pressed, whichever way its band comes. `sweepFrom`
//     gives the place the band comes from instead (on a side, the place of that side in line with
//     the control; for a ring, the control), so that the bend and the light are one thing. A
//     caller that wants glimm's own gives `at` itself, as this site's theme switch does;
//   · the lean begins with the slide (`pullPage`), which is ours: glimm's demo is a button, and
//     its page leans in only once it has been pressed. Here the page is drawn in as the thumb is
//     pulled, `SWEEP.drag` of the way by the end of the track, and goes back with the thumb when
//     it is let go early; the sweep takes the lean from where the slide left it. The slide is
//     read from outside, by its `aria-valuenow`: the kit is not touched.
// It runs on the engine's frame, and brings its own CSS (the view transition's pictures are
// placed by hand; see SWEEP_CSS). Nothing plays under reduced motion, without WebGL, or in a
// browser without view transitions: the caller turns the page as it did before.
// COPY THIS FILE VERBATIM. MIT — https://github.com/bilalgursen/liquid-glass

import { drawDom } from './dom-snapshot'
import { clamp, getGlassEngine, surfaceColorOf } from './engine'
import { GATHER, leanPage, warmLean, type PageLean } from './glass-gather'
import { COVER_ZONE, defaultStyle, duration, lightStyle, makeParticles, newFront, particleAt, rimLumps, waveFront, type Palette, type Rect, type RGB, type WaveStyle, type WaveType } from './glass-wave-model'
import { WaveRenderer, type DotBuffer } from './glass-wave-renderer'

/**
 * The turn. Times in ms: `gather` is how long the page takes to lean in while the work runs (and
 * the least the work is given), `snap` how long the rest of the way takes once it is done (the
 * whole way: less from where the lean already is), `release` how long the page takes to let go
 * (the old page, that is: what is left of the lean goes with it once the band has crossed),
 * `run` how long the band travels, `ramp` how long it takes to come up to strength. `hold` is how
 * far in the page leans while it waits and `strike` how far in the blow takes it once the work is
 * done (1 is as far as a slide pulls the page at most; up to 2 is further in), `sink` how far what
 * was pressed goes in with the page once its sweep has begun (0: it is left as it is, the page
 * leaning in around it; 1: it shrinks towards the point as the page beside it does; a slide's pull
 * before the sweep is never touched), `beat` how long the blow waits once the work is done (ms; 0:
 * it lands at once): what was pressed shows its success in that time, its swell and its light, and
 * the blow lands as the light fades (the page takes that much longer to lean in, so it never stands
 * still), and `peek` how far
 * along its travel the band waits. The blow lands as the band leaves: a crest runs out of the
 * slide through the old page, `ripple` strong (0: none; 1: a toast's own) and `rippleRun` ms to
 * the end of the lean's field. The band: `tight` is how narrow it is (higher is narrower), `curve` how far its ends
 * trail its middle (a share of the screen's height), `alpha` its strength at the crest,
 * `brightness` its colour on a light page and `dim` on a dark one, `swell` the highlights on the
 * crest. `palette` is a + b × cos(2π(c × t + d)), a triplet each. `from` is where the band comes
 * from: a side of the screen, or `center`, a ring that opens from the place that was pressed.
 * `colors` is four colours of your own (hex) in place of the palette; `null` keeps the palette. A
 * band given colours is a front with a wake (`wake`), and reads them from the back of the wake to
 * its front: deep, vivid, light, pale. `edge` is how far in from the edges of the screen the band leaves its colour
 * where it has passed (CSS px; 0: it leaves none). `tones` is how far the colours run across the
 * band's own width and along it (round a ring), so that it shows several of them at once
 * (0: the band is the colour of where it is on the screen, as glimm's is). `soft` is how wide the
 * old page runs into the new one under a band from a side, in half-widths of the band either side
 * of its crest (0: the old page is cut along the crest; glimm's own dissolve is 1.2), and `dusk`
 * how much the rest of the page darkens while it leans in, least at the point (0 to 1; glimm's is
 * 0.09). `wake` turns a band with `colors`
 * into a front with a wake, and is how long the wake is (CSS px; 0: that band is a crest too, as
 * above, its four colours run into one another); the palette's band is a crest whatever it is.
 * `line` is how thick the pale line at the front is (CSS px) and `dots` how many specks of
 * light the wake carries (0 to 1). With a wake, `tones` is how uneven its length is, and `linger`
 * how long the colour stays on an edge: until the front is that many screens past it.
 * While the slide is pulled (`pullPage`): `drag` is how far in the page has leaned by the end of
 * the track (0 to 1; 0: it waits for the slide to end), `dragCurve` how the lean follows the thumb
 * (1: with it, higher: late, lower: early) and `dragHaze` how soft the ring around the point is
 * by then (0 to 1). `warm` is how long after `pullPage` is called what the lean and the sweep make
 * the first time is made ahead (ms; 0: as they are first needed, in the middle of the first pull).
 * `look` is what crosses the screen once the page has been struck: `wave`. (`band` is the band
 * that plays where there is no WebGL2, which all of the numbers above about a band belong to; it
 * is not offered as a look, and is kept only for a turn that is drawn as glimm's own, such as a
 * theme switch.) `wave` is the wave's own numbers, over the defaults of
 * its type (a ring for `center`, a front for a side; see glass-wave-model.ts), and `letGo` how long
 * the page takes to let go of its lean as the wave leaves (ms).
 */
export type SweepFrom = 'top' | 'bottom' | 'left' | 'right' | 'center'
const FROM: SweepFrom[] = ['top', 'bottom', 'left', 'right', 'center']
/** What crosses the screen once the page has been struck: the wave. `band` is the band that plays where there is no WebGL2, not a look to choose. */
export type SweepLook = 'wave' | 'band'
/** Any of the wave's own numbers (`glass-wave-model.ts`), over the defaults of its type. Lengths are in points: they grow with the screen. */
export type SweepWave = Partial<Omit<WaveStyle, 'type' | 'palette' | 'cornerRadius'>>

export const SWEEP = {
  look: 'wave' as SweepLook,
  wave: {} as SweepWave,
  letGo: 240,
  from: 'top' as SweepFrom,
  colors: null as readonly string[] | null,
  edge: 0,
  tones: 1,
  soft: 0,
  dusk: 0,
  wake: 600,
  line: 30,
  dots: 0.5,
  linger: 0.5,
  drag: 0.2,
  dragCurve: 3,
  dragHaze: 1,
  warm: 3000,
  gather: 1500,
  hold: 1.35,
  strike: 1.8,
  sink: 0,
  beat: 0,
  snap: 700,
  ripple: 1,
  rippleRun: 900,
  release: 1200,
  run: 1700,
  ramp: 140,
  peek: 0.08,
  tight: 15,
  curve: 0.4,
  alpha: 1.1,
  brightness: 1.8,
  dim: 1.8,
  swell: 0.3,
  palette: {
    a: [0.3868, 0.4775, 0.9051],
    b: [0.3987, 0.2431, 0.0931],
    c: [0.5, 0.5, 0.5],
    d: [0.4333, 0.0268, 0.7671],
  },
}

/**
 * The view transition's pictures, placed by hand: the browser's cross-fade is off, the old page
 * stays in front of the new one (the sweep cuts it to what is ahead of the band), and the lean
 * and the band are layers of their own that keep being drawn. What a ring comes out from under
 * (`data-sweep-kept`, for as long as the turn lasts) is a layer over the band: as it is on the
 * new page when it is still there, and as a picture of what it was when it is not. The pictures
 * stay up until the sweep ends the transition, and take no press. All of it holds only while a sweep is on the
 * screen (`html[data-sweep]`). Added to the page once, on the first sweep. The page's own
 * view transition names are held off by `unname` (`data-sweep-unnamed`), not by a rule on every element.
 */
export const SWEEP_CSS = `
html[data-sweep] { view-transition-name: root !important; }
html[data-sweep] [data-sweep-unnamed] { view-transition-name: none !important; }
html[data-sweep] [data-glass-gather] { view-transition-name: sweep-lean !important; }
html[data-sweep] [data-sweep-band] { view-transition-name: sweep-band !important; }
html[data-sweep] [data-sweep-kept] { view-transition-name: sweep-keep !important; }
@keyframes sweep-hold { from { opacity: 1; } to { opacity: 1; } }
html[data-sweep]::view-transition { pointer-events: none; }
html[data-sweep]::view-transition-group(*) { animation: sweep-hold 86400s linear both; }
html[data-sweep]::view-transition-image-pair(*) { isolation: auto; }
html[data-sweep]::view-transition-old(*),
html[data-sweep]::view-transition-new(*) { animation: none; mix-blend-mode: normal; opacity: 1; }
html[data-sweep]::view-transition-old(root) { z-index: 2; }
html[data-sweep]::view-transition-new(root) { z-index: 1; }
html[data-sweep]::view-transition-group(sweep-lean) { z-index: 2147483645; }
html[data-sweep]::view-transition-group(sweep-band) { z-index: 2147483646; }
html[data-sweep]::view-transition-group(sweep-keep) { z-index: 2147483647; }
html[data-sweep]::view-transition-old(sweep-lean),
html[data-sweep]::view-transition-old(sweep-band),
html[data-sweep]::view-transition-old(sweep-keep) { display: none; }
html[data-sweep]::view-transition-old(sweep-keep):only-child { display: block; }
`

/** How long the new page may take to be there inside the transition (ms): the browser paints nothing while it waits. */
const FREEZE = 200
/** What ends the transition at once: the page under it is wanted. */
const INPUT = ['pointerdown', 'wheel', 'keydown'] as const

const VERTEX = `
attribute vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }`

// (No backticks in here, not even in a comment: this is a template string.)
const FRAGMENT = `
precision mediump float;
uniform vec2  uRes;
uniform float uTime;
uniform float uProgress;    // 0..1 along the travel
uniform float uAlpha;
uniform float uTight;
uniform vec2  uTravel;      // where the crest starts and ends, in screens from the side it leaves
uniform float uFrom;        // 0 top, 1 bottom, 2 left, 3 right, 4 a ring from uOrigin
uniform vec2  uOrigin;      // where the ring opens, in pixels from the top left corner
uniform float uEdge;        // how far in from the edges its colour is left, in pixels (0: none)
uniform float uWake;        // how long the wake behind the front is, in pixels (0: a crest)
uniform float uLine;        // how thick the pale line at the front is, in pixels
uniform float uDots;        // how many specks of light the wake carries, 0..1
uniform float uDpr;
uniform float uLinger;      // how far past an edge the front is when its colour has gone, in screens
uniform vec4  uUnder;       // what a ring comes out from under: its centre and half size, in pixels (no size: nothing)
uniform float uUnderR;      // its corner radius, in pixels
uniform float uUnderA;      // 0..1, how much of it is still kept clear of the band
uniform float uDusk;        // 0..1, how much the page away from uOrigin darkens (while it leans in)
uniform float uTones;       // how far the colours run across the band and along it
uniform float uStops;       // 1: four colours of its own, 0: the palette
uniform vec3  uC0;
uniform vec3  uC1;
uniform vec3  uC2;
uniform vec3  uC3;
uniform float uHue;
uniform float uBrightness;
uniform float uSwell;
uniform float uCurve;       // how far the ends trail the middle, in screen heights
uniform float uCenter;      // where the curve centres, 0..1 across
uniform vec3  uPalA;
uniform vec3  uPalB;
uniform vec3  uPalC;
uniform vec3  uPalD;

#define PI 3.14159265359

vec3 pal(float t) {
  if (uStops < 0.5) return uPalA + uPalB * cos(2.0 * PI * (uPalC * t + uPalD));
  // Four colours in a ring, each run into the next.
  float f = fract(t) * 4.0;
  float k = smoothstep(0.0, 1.0, fract(f));
  if (f < 1.0) return mix(uC0, uC1, k);
  if (f < 2.0) return mix(uC1, uC2, k);
  if (f < 3.0) return mix(uC2, uC3, k);
  return mix(uC3, uC0, k);
}

// The page under the band darkens a little while it leans in, least at the point it leans towards.
vec4 dusked(vec4 c) {
  if (uDusk <= 0.0) return c;
  vec2 at = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  float near = exp(-distance(at, uOrigin) / (0.45 * min(uRes.x, uRes.y)));
  return vec4(c.rgb, c.a + (1.0 - c.a) * uDusk * (1.0 - near));
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 s = vec2(uv.x, 1.0 - uv.y);   // from the top left corner
  // What a ring comes out from under is left clear: the band is drawn around it, not over it.
  float clear = 1.0;
  if (uUnder.z > 0.0) {
    vec2 q = abs(s * uRes - uUnder.xy) - uUnder.zw + uUnderR;
    float edge = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - uUnderR;
    clear = mix(1.0, smoothstep(-0.5 * uDpr, 0.5 * uDpr, edge), uUnderA);
  }
  float pos = uTravel.x + uProgress * (uTravel.y - uTravel.x);
  float cross = s.x;
  float unit = uRes.y;   // what d is measured in, in pixels
  float d;
  if (uFrom > 3.5) {
    // A ring: how far out from where it opened, in screen heights.
    d = distance(s * uRes, uOrigin) / uRes.y - pos;
  } else {
    // A band: away from the side it leaves, down the screen from the top.
    bool sideways = uFrom > 1.5;
    float axis = sideways ? s.x : s.y;
    if (sideways) cross = s.y;
    if (mod(uFrom, 2.0) > 0.5) axis = 1.0 - axis;
    float shape = sideways ? uRes.x / uRes.y : uRes.y / uRes.x;
    if (sideways) unit = uRes.x;

    // The ends trail the middle on a parabola.
    float c = (cross - uCenter) / 0.5;
    float cc = clamp(c, -1.0, 1.0);
    d = axis - pos + uCurve * cc * cc;
    // Measured square to the band, not along its travel: its slanted ends would come out thinner.
    // Past the end of the curve (a band centred on something near a side of the screen runs
    // straight from there on) the measure is let go over a quarter of the screen, not at once:
    // the band would change its width along a line.
    float bend = 2.0 * uCurve * cc / 0.5 * (1.0 - smoothstep(1.0, 1.5, abs(c))) * shape;
    d /= sqrt(1.0 + bend * bend);
  }
  if (uWake > 0.5 && uStops > 0.5) {
    // A front with a wake. From the front back: a pale line, the light colour, the vivid one,
    // then the deep one thinning out; ahead of it, a faint dark haze.
    float far = d * unit;
    vec2 at = s * uRes;
    float turn = uFrom > 3.5 ? atan(at.y - uOrigin.y, at.x - uOrigin.x) / (2.0 * PI) : cross;
    float uneven = 1.0 + uTones * (sin(turn * 2.0 * PI * 3.0 + uTime * 0.6) * 0.18 + sin(turn * 2.0 * PI * 7.0 - uTime * 0.4) * 0.08);
    float b = max(-far, 0.0) / (uWake * uneven);
    float a = max(far, 0.0) / (uWake * 0.3);
    vec3 wakeCol = b < 0.07 ? mix(uC3, uC2, b / 0.07) : b < 0.22 ? mix(uC2, uC1, (b - 0.07) / 0.15) : mix(uC1, uC0, clamp((b - 0.22) / 0.4, 0.0, 1.0));
    float wakeA = step(far, 0.0) * min(0.9 * exp(-b * 4.5) + 0.35 * (1.0 - smoothstep(0.35, 1.0, b)), 1.0);
    float hazeA = step(0.0, far) * 0.45 * exp(-a * a * 1.6);
    vec3 rgb = uC0 * 0.45 * hazeA + wakeCol * wakeA;
    float alpha = hazeA + wakeA;

    // Specks of light in the wake, each in a cell of its own, coming and going.
    vec2 cell = floor(at / (16.0 * uDpr));
    float h = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
    vec2 spot = (cell + 0.2 + 0.6 * vec2(fract(h * 17.0), fract(h * 71.0))) * 16.0 * uDpr;
    float speck = step(1.0 - uDots * 0.35, h) * (1.0 - smoothstep(0.5 * uDpr, 1.5 * uDpr, distance(at, spot)));
    speck *= (0.5 + 0.5 * sin(uTime * 3.0 + h * 40.0)) * step(far, 0.0) * (1.0 - smoothstep(0.1, 1.0, b));
    rgb = rgb * (1.0 - speck) + vec3(speck);
    alpha = alpha * (1.0 - speck) + speck;

    // The colour it leaves on the edges of the screen: pale as it arrives, then vivid, then deep, then gone.
    float behindIt = max(-d, 0.0);
    float inset = min(min(at.x, uRes.x - at.x), min(at.y, uRes.y - at.y)) / max(uEdge, 1.0);
    float age = clamp(behindIt / uLinger, 0.0, 1.0);
    vec3 rimCol = age < 0.12 ? mix(uC3, uC2, age / 0.12) : age < 0.4 ? mix(uC2, uC1, (age - 0.12) / 0.28) : mix(uC1, uC0, (age - 0.4) / 0.6);
    rimCol = mix(rimCol, uC0, clamp(inset * 0.6, 0.0, 1.0));
    float rimA = exp(-inset * inset) * smoothstep(0.0, 0.04, behindIt) * (1.0 - smoothstep(0.55, 1.0, age)) * step(0.5, uEdge);
    rgb = rgb * (1.0 - rimA) + rimCol * rimA;
    alpha = alpha * (1.0 - rimA) + rimA;

    // The line at the front, over all of it.
    float line = 0.85 * exp(-far * far / (uLine * uLine));
    rgb = rgb * (1.0 - line) + mix(uC3, vec3(1.0), 0.6) * line;
    alpha = alpha * (1.0 - line) + line;

    float k = min(uAlpha, 1.0);
    gl_FragColor = dusked(vec4(rgb * uBrightness * k, alpha * k) * clear);
    return;
  }

  float band = exp(-d * d * uTight);

  // The slope of the crest, as if it stood up from the page: the colours turn with it.
  float slope = -2.0 * d * uTight * band;
  vec3 N = normalize(vec3(0.0, -slope * 0.18, 1.0));

  // A short, faint wake behind the crest, and a halo while it is mid-screen.
  float behind = max(-d, 0.0);
  float trail = smoothstep(0.0, 0.08, behind) * (1.0 - smoothstep(0.12, 0.65, behind)) * 0.10;
  float halo = exp(-d * d * 2.5) * 0.05 * 4.0 * uProgress * (1.0 - uProgress);
  // The colour it leaves on the edges of the screen, where it has passed.
  vec2 px = s * uRes;
  float inset = min(min(px.x, uRes.x - px.x), min(px.y, uRes.y - px.y)) / max(uEdge, 1.0);
  float rim = exp(-inset * inset) * smoothstep(0.0, 0.12, behind) * step(0.5, uEdge);
  float intensity = clamp(max(band, trail) + halo * (1.0 - band) + rim, 0.0, 1.0);

  float ripple = sin(cross * 12.0 + uv.y * 3.0 + uTime * 0.40) * 0.015;
  float t = N.y * 0.08 + uv.y * 0.90 + cross * 0.16 + ripple + uHue + uTime * 0.04;
  // Several tones at once: the colours run across the band, front to back, and drift along it.
  float along = uFrom > 3.5 ? atan(s.y * uRes.y - uOrigin.y, s.x * uRes.x - uOrigin.x) / (2.0 * PI) : cross;
  t += uTones * (d * 2.4 + sin(along * 2.0 * PI * 2.0 + uTime * 0.30) * 0.14 + sin(along * 2.0 * PI * 5.0 - uTime * 0.22) * 0.06);
  // Neighbouring hues run into one another instead of standing in lanes (less so with tones on: they would run into one).
  float near = mix(0.18, 0.05, clamp(uTones, 0.0, 1.0));
  vec3 col = (pal(t) * 0.50 + pal(t - near) * 0.25 + pal(t + near) * 0.25) * uBrightness;

  vec3 H = normalize(normalize(vec3(0.35, 0.55, 0.9)) + vec3(0.0, 0.0, 1.0));
  float fresnel = pow(1.0 - clamp(N.z, 0.0, 1.0), 3.0);
  float spec = pow(clamp(dot(N, H), 0.0, 1.0), 80.0);

  // Weaker as it comes on and as it leaves the screen.
  float entry = mix(0.2, 1.0, 4.0 * uProgress * (1.0 - uProgress));
  float bodyA = intensity * uAlpha * entry;
  float high = band * uAlpha * entry * uSwell;
  vec3 emit = (col * fresnel * 0.55 + vec3(spec) * 1.1) * high;
  gl_FragColor = dusked(vec4(col * bodyA + emit, min(bodyA + (fresnel * 0.4 + spec * 0.9) * high, 1.0)) * clear);
}`

type Band = {
  canvas: HTMLCanvasElement
  gl: WebGLRenderingContext
  at: Record<string, WebGLUniformLocation | null>
  hue: number
  born: number
}

let band: Band | null | undefined

/** The one band of the site: its canvas, its context and its program, made on the first sweep. `null`: no WebGL. */
function bandOf(): Band | null {
  if (band !== undefined) return band
  band = null
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, premultipliedAlpha: true, depth: false, stencil: false })
  if (!gl) return null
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
    console.warn('[sweep] the band shader failed to compile', gl.getShaderInfoLog(fs))
    return null
  }
  gl.useProgram(program)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const attr = gl.getAttribLocation(program, 'a')
  gl.enableVertexAttribArray(attr)
  gl.vertexAttribPointer(attr, 2, gl.FLOAT, false, 0, 0)
  const at: Band['at'] = {}
  for (const name of ['uRes', 'uTime', 'uProgress', 'uAlpha', 'uTight', 'uTravel', 'uHue', 'uBrightness', 'uSwell', 'uCurve', 'uCenter', 'uFrom', 'uOrigin', 'uEdge', 'uWake', 'uLine', 'uDots', 'uDpr', 'uLinger', 'uUnder', 'uUnderR', 'uUnderA', 'uDusk', 'uTones', 'uStops', 'uC0', 'uC1', 'uC2', 'uC3', 'uPalA', 'uPalB', 'uPalC', 'uPalD']) at[name] = gl.getUniformLocation(program, name)
  // Over the whole screen and over everything; it takes no press, and no glass pictures it.
  canvas.setAttribute('aria-hidden', 'true')
  canvas.setAttribute('data-glass-skip', '')
  canvas.setAttribute('data-sweep-band', '')
  canvas.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483000;pointer-events:none;margin:0'
  // A context the GPU took back is made again on the next sweep.
  canvas.addEventListener('webglcontextlost', () => {
    canvas.remove()
    band = undefined
  })
  bringCss()
  band = { canvas, gl, at, hue: Math.random() * 0.4, born: performance.now() }
  return band
}

/** The sweep's own CSS, added to the page once. */
function bringCss() {
  if (document.querySelector('style[data-sweep-css]')) return
  const css = document.createElement('style')
  css.setAttribute('data-sweep-css', '')
  css.textContent = SWEEP_CSS
  document.head.appendChild(css)
}

/**
 * The page's own view transition names, held off while a sweep turns it, so that the page is one
 * picture: the elements that carry a name are found by their style and marked, and the sweep's CSS
 * takes the name off them; `marked` gathers them, the old page's and then the new one's, for
 * `rename`. (A rule on every element did the same at a cost to every element's style, the new
 * page's too, worked out while the browser holds the screen still to put it up.) What is inside an
 * element that is not displayed is not looked at: none of it is in the transition, whatever its
 * name, and the browser has no style for it, so asking for one made it work out every element's
 * there, one by one (a docs sidebar hidden on a phone), inside the frame the screen stands still in.
 */
function unname(marked: Set<Element>) {
  const walk = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT)
  let el = walk.nextNode() as Element | null
  while (el) {
    let shown = true
    if (!marked.has(el) && !el.hasAttribute('data-glass-gather') && !el.hasAttribute('data-sweep-band')) {
      const style = getComputedStyle(el)
      const name = style.getPropertyValue('view-transition-name')
      if (name && name !== 'none') {
        el.setAttribute('data-sweep-unnamed', '')
        marked.add(el)
      }
      shown = style.display !== 'none'
    }
    el = (shown ? walk.nextNode() : past(walk)) as Element | null
  }
}
/** The next element after the walk's one and all that is inside it, or null at the end. */
function past(walk: TreeWalker) {
  do {
    if (walk.nextSibling()) return walk.currentNode
  } while (walk.parentNode())
  return null
}
function rename(marked: Set<Element>) {
  for (const el of marked) el.removeAttribute('data-sweep-unnamed')
  marked.clear()
}

// ── The wave ─────────────────────────────────────────────────────────────────
//
// What crosses the screen once the page has been struck (`SWEEP.look`, `wave`): Jakub Antalik's Distortion Waves (libraries.dev/waves, MIT). Its timeline
// and its shader are his files, taken whole (glass-wave-model.ts, glass-wave-renderer.ts): a front
// that bends and blurs the page as it passes, colour on the front and left on the edges of the
// screen, and particles thrown out ahead. What is written here is what a whole page needs that a
// card of his package does not:
//   · his package shows its second view from a picture until the front has left, then swaps. A
//     page is turned inside a view transition instead, as the band's is: the browser holds the old
//     page over the new one, and that picture is cut along a line a little behind the front,
//     every frame. So the new page is the page itself, live, right behind the wave, and the old
//     one the browser's own picture ahead of it; the wave's canvas owns only what it bends, blurs
//     or colours in between (`release` of the renderer is ours, for that);
//   · the two pictures the lens reads are taken with the kit's `drawDom`, the old page before the
//     transition and the new one inside it, each in the task it is asked in;
//   · his wave draws the screen in towards its source before it leaves (`pull`, `inhale`). Here the
//     page has already leaned in and been struck (`leanPage`), so the wave leaves at once and the
//     lean lets go as it does (`SWEEP.letGo`);
//   · a band `from` a side: his wave goes up from the bottom or across from the left. From the top
//     or the right it is the same wave in a mirror: the pictures are taken mirrored and the canvas
//     is turned over.

type Wave = { canvas: HTMLCanvasElement; renderer: WaveRenderer; pictures: [HTMLCanvasElement, HTMLCanvasElement]; cut: [CSSStyleRule, CSSStyleRule] | null }
let wave: Wave | null | undefined

/** The screen the wave was tuned on: a point is as many CSS px as this screen is larger. */
const PHONE = 393 * 852
/** The most pixels a picture of the page is taken at. */
const MOST = 9_000_000
/**
 * The wave gathers first, as his does (`anticipation`): the page is drawn towards where it will
 * leave from (what was pressed, for a ring; an edge of the screen, where light gathers and
 * particles run in), and then it leaves. Only a ring that a slide has pulled the page in for
 * (`pullPage`) leaves at once: that page has leaned in and been struck already.
 */
const AT_ONCE: SweepWave = { anticipation: 0, pull: 0, inhale: 0, gatherGlow: 0, gatherDots: 0 }

/** The wave's canvas, its renderer and its two pictures of the page, made on the first sweep. `null`: no WebGL2. */
function waveOf(): Wave | null {
  if (wave !== undefined) return wave
  wave = null
  const canvas = document.createElement('canvas')
  const renderer = new WaveRenderer(canvas, { alpha: true })
  if (!renderer.ok) return null
  canvas.setAttribute('aria-hidden', 'true')
  canvas.setAttribute('data-glass-skip', '')
  canvas.setAttribute('data-sweep-band', '')
  canvas.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483000;pointer-events:none;margin:0'
  // Text drawn in a canvas takes its smoothing from the canvas's place in the document: one that
  // is not in it draws every letter heavier than the page does. So the pictures lie, unseen, in the page.
  const picture = () => {
    const made = document.createElement('canvas')
    made.setAttribute('aria-hidden', 'true')
    made.setAttribute('data-glass-skip', '')
    made.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none'
    return made
  }
  const made: Wave = { canvas, renderer, pictures: [picture(), picture()], cut: null }
  // A context the GPU took back is made again on the next sweep.
  canvas.addEventListener('webglcontextlost', () => {
    canvas.remove()
    for (const p of made.pictures) p.remove()
    wave = undefined
  })
  bringCss()
  // Where the old page is cut, written every frame: the old page's picture, and the lean's, which is a picture of it too.
  try {
    const css = document.createElement('style')
    css.setAttribute('data-sweep-cut', '')
    document.head.appendChild(css)
    const sheet = css.sheet
    if (sheet) {
      sheet.insertRule('html[data-sweep]::view-transition-old(root) {}', 0)
      sheet.insertRule('html[data-sweep]::view-transition-new(sweep-lean) {}', 1)
      made.cut = [sheet.cssRules[0] as CSSStyleRule, sheet.cssRules[1] as CSSStyleRule]
    }
  } catch {}
  wave = made
  return made
}

const rgb255 = (hex: string): RGB => {
  const [r, g, b] = rgb(hex)
  return [r * 255, g * 255, b * 255]
}
const blend = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]

/**
 * The wave's colours. Four of your own are read as the band read them (deep, vivid, light, pale):
 * the wave runs through them, the pale one rides ahead of the front and the deep one trails it.
 * Without them, the kit's palette, read at seven places.
 */
function paletteOf(colors: readonly string[] | null, pal: (typeof SWEEP)['palette']): Palette {
  if (colors) {
    const [deep, vivid, light, pale] = [0, 1, 2, 3].map((i) => rgb255(colors[i % colors.length]))
    return { colors: [vivid, light, deep, pale, vivid, blend(light, pale, 0.5), blend(vivid, deep, 0.5)], ahead: pale, behind: deep }
  }
  const at = (t: number): RGB => [0, 1, 2].map((i) => clamp(pal.a[i] + pal.b[i] * Math.cos(2 * Math.PI * (pal.c[i] * t + pal.d[i]))) * 255) as RGB
  return { colors: [0, 1, 2, 3, 4, 5, 6].map((i) => at(i / 7)), ahead: blend(at(0.2), [255, 255, 255], 0.45), behind: blend(at(0.7), [0, 0, 0], 0.3) }
}

let swatch: CanvasRenderingContext2D | null = null
/**
 * Whether a colour is a light surface: Distortion Waves' own rule (onLightSurface in its
 * capture.ts). The colour is read off a canvas of one pixel that is never in the page: nothing
 * in the DOM is touched as a turn begins.
 */
function onLight(css: string): boolean {
  if (!swatch) {
    const made = document.createElement('canvas')
    made.width = made.height = 1
    swatch = made.getContext('2d', { willReadFrequently: true })
  }
  if (!swatch) return false
  swatch.clearRect(0, 0, 1, 1)
  swatch.fillStyle = css
  swatch.fillRect(0, 0, 1, 1)
  const [r, g, b] = swatch.getImageData(0, 0, 1, 1).data
  const lin = (x: number) => ((x /= 255) <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4))
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) > 0.3
}

type WaveTurn = Pick<SweepOptions, 'keep' | 'under' | 'span' | 'above' | 'work' | 'change'> & {
  point: { x: number; y: number }
  S: typeof SWEEP
  from: SweepFrom
  colors: readonly string[] | null
  taken: Pulled | null
  engine: NonNullable<ReturnType<typeof getGlassEngine>>
  w: Wave
}

/** The page turns behind the wave: the lean and the blow are the band's own, to the number; what crosses the screen after them is the wave. */
function turnBehindWave({ point, keep, under, span, above, work, change, S, from, colors, taken, engine, w }: WaveTurn) {
  playing = true
  // What was pressed takes no second press until the page has turned. (It gets the focus back if it had it.)
  const pressed = keep instanceof HTMLElement ? keep : null
  const focused = pressed?.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null
  if (pressed) pressed.inert = true
  const giveBack = () => {
    if (!pressed || !pressed.inert) return
    pressed.inert = false
    if (focused?.isConnected && document.activeElement === document.body) focused.focus({ preventScroll: true })
  }
  const { canvas, renderer, pictures } = w
  const root = document.documentElement
  const W = innerWidth
  const H = innerHeight

  // (A lean that a scroll ended on the way has left the page: the sweep starts one of its own, flat.)
  const held = taken?.lean.canvas.isConnected ? taken : null
  // The wave brings its own way in (it gathers: see AT_ONCE), a ring as a front from an edge: the
  // page is not leaned in or struck first, in a picture of its own, and nothing waits for a lean.
  // Only a page a slide has already pulled in keeps its lean, and is struck from there.
  const plain = !held
  let lean: PageLean | null = held ? held.lean : plain ? null : leanAround(point, span, keep, above)
  const leanFrom = held?.gather ?? 0
  const hazeFrom = held?.haze ?? 0
  const sunk = sinking(keep, point, S.sink, leanFrom)
  /** The work is done: the blow waits a beat (`SWEEP.beat`), for the success to show on what was pressed. */
  const after = () => (S.beat > 0 ? wait(S.beat) : undefined)

  // The wave of this turn. His goes up from the bottom or across from the left: from the top or
  // the right it is that one in a mirror (see `take` and the canvas's transform).
  const ring = from === 'center'
  const type: WaveType = ring ? 'center' : from === 'left' || from === 'right' ? 'horizontal' : 'vertical'
  const flipX = from === 'right'
  const flipY = from === 'top'
  const k = clamp(Math.sqrt((W * H) / PHONE), 0.6, 2.2)
  const vw = W / k
  const vh = H / k
  const base = defaultStyle(type)
  const into = base as unknown as Record<string, number>
  for (const [key, v] of Object.entries({ ...(ring && !plain ? AT_ONCE : null), ...S.wave })) if (typeof v === 'number' && Number.isFinite(v)) into[key] = v
  base.palette = paletteOf(colors, S.palette)
  base.cornerRadius = 0
  // The hairline and the particles grow with the square root of the scale: a screen twice the size wants a firmer line, not one twice as thick.
  base.hairlineWidth /= Math.sqrt(k)
  base.particleSize /= Math.sqrt(k)
  // On a light page the wave takes his look for a light surface (lightStyle, and uLight in the
  // shader), by his rule: the luminance of the page's own colour, read as the wave leaves.
  const light = onLight(surfaceColorOf(document.body))
  const style = light ? lightStyle(base) : base
  const total = duration(style)
  const particles = makeParticles(style)
  const dots: DotBuffer = { data: new Float32Array(particles.length * 3), count: 0 }
  const front = newFront()
  const spot = { x: 0, y: 0, a: 0 }

  // Where it leaves from, in the wave's own (mirrored) screen: a ring from under what was pressed,
  // a front from the edge of the screen, in line with the point the page leaned towards.
  const over = ring && under?.isConnected ? under.getBoundingClientRect() : null
  const px = flipX ? W - point.x : point.x
  const py = flipY ? H - point.y : point.y
  let css: Rect
  if (ring) css = over && over.width > 0 ? { x: over.left, y: over.top, w: over.width, h: over.height } : { x: px - 29 * k, y: py - 29 * k, w: 58 * k, h: 58 * k }
  else if (type === 'horizontal') {
    // From a side it leaves along the whole of that edge, top to bottom.
    const long = H - 48 * k
    css = { x: -20 * k, y: (H - long) / 2, w: 40 * k, h: long }
  } else {
    // From the top or the bottom too: the whole of that edge, side to side.
    const long = W - 48 * k
    css = { x: (W - long) / 2, y: H - 20 * k, w: long, h: 40 * k }
  }
  const src: Rect = { x: css.x / k, y: css.y / k, w: css.w / k, h: css.h / k }

  // The pictures the lens reads: the viewport, as the page is in it now.
  const bs = Math.min(2, devicePixelRatio || 1, Math.sqrt(MOST / (W * H)))
  const PW = Math.max(1, Math.round(W * bs))
  const PH = Math.max(1, Math.round(H * bs))
  const skip = (el: Element) => el.hasAttribute('data-glass-skip') || el === keep
  const take = (which: 0 | 1, slot: 'content' | 'revealed') => {
    const picture = pictures[which]
    if (!picture.isConnected) document.body.appendChild(picture)
    if (picture.width !== PW || picture.height !== PH) {
      picture.width = PW
      picture.height = PH
    }
    const ctx = picture.getContext('2d')
    if (!ctx) return false
    ctx.setTransform(flipX ? -bs : bs, 0, 0, flipY ? -bs : bs, flipX ? PW : 0, flipY ? PH : 0)
    ctx.globalAlpha = 1
    ctx.fillStyle = surfaceColorOf(document.body)
    ctx.fillRect(0, 0, W, H)
    drawDom(ctx, document.body, { origin: { left: 0, top: 0 }, region: { left: 0, top: 0, right: W, bottom: H }, skip })
    renderer.setScreen(picture, vw, vh, style.blur, slot)
    return true
  }
  canvas.width = PW
  canvas.height = PH
  // As large as the window, scrollbars included (see the band).
  canvas.style.width = `${W}px`
  canvas.style.height = `${H}px`
  canvas.style.transform = flipX || flipY ? `scale(${flipX ? -1 : 1}, ${flipY ? -1 : 1})` : ''
  renderer.clear()

  /** What is still ahead of the wave, as a polygon of the screen (moved by dx, dy for a layer that is not at its corner): the screen, with a hole a little behind the front. */
  const ahead = (dx = 0, dy = 0) => {
    const l = front.radius - COVER_ZONE
    if (l <= 0) return 'none'
    const points: string[] = []
    const add = (x: number, y: number) => points.push(`${(x - dx).toFixed(1)}px ${(y - dy).toFixed(1)}px`)
    for (const [x, y] of [[-0.02, -0.02], [1.02, -0.02], [1.02, 1.02], [-0.02, 1.02], [-0.02, -0.02]]) add(x * W, y * H)
    const cs = Math.cos(front.tilt)
    const sn = Math.sin(front.tilt)
    for (let i = 0; i <= 56; i++) {
      const turn = (i / 56) * Math.PI * 2
      // The front's own shape: a circle, or one drawn out along the edge it left (its spine) and squashed.
      const qx = ((Math.cos(turn) >= 0 ? front.spine : -front.spine) + l * Math.cos(turn)) / front.squash
      const qy = l * Math.sin(turn)
      const x = (front.ox + cs * qx - sn * qy) * k
      const y = (front.oy + sn * qx + cs * qy) * k
      add(flipX ? W - x : x, flipY ? H - y : y)
    }
    return `polygon(evenodd, ${points.join(', ')})`
  }
  /** How far behind the front the canvas keeps the new page's picture: past where the old page is cut, however the front is bent. */
  const release = COVER_ZONE + style.swell + 12

  /** waiting: the work runs · snap: it is done, the lean goes all the way in · turn: the browser is swapping the pages · run: the wave crosses. */
  let phase: 'waiting' | 'snap' | 'turn' | 'run' = 'waiting'
  const began = performance.now()
  let readyAt = 0
  let snapFrom = 0
  let runAt = 0
  let breakFrom = 1
  let now = { gather: leanFrom, haze: hazeFrom }
  /** Both pages are in the wave: the old one ahead of the front, the new one behind it. Not so: the wave bends the page that is there. */
  let two = false

  let transition: ViewTransition | null = null
  let keptFade: Animation | null = null
  /** What carries a view transition name of its own, on either page (`unname`). */
  const unnamed = new Set<Element>()
  const uncut = () => {
    for (const rule of w.cut ?? []) rule.style.clipPath = ''
  }
  /** The old page goes, and the lean with it: only the transition's cut keeps the new page clear of them. From here on the wave bends the new page alone. */
  const leave = () => {
    const early = !!transition && !front.hasCleared
    transition?.skipTransition()
    lean?.end()
    lean = null
    giveBack()
    if (early && two) {
      two = false
      take(1, 'content')
    }
  }
  const release_ = (event: Event) => {
    leave()
    if (event instanceof PointerEvent && event.isPrimary && event.button === 0) handOn(event)
  }
  const settle = () => {
    transition = null
    keptFade?.cancel()
    keptFade = null
    uncut()
    for (const type of INPUT) removeEventListener(type, release_, true)
    root.removeAttribute('data-sweep')
    rename(unnamed)
    keep?.removeAttribute('data-sweep-kept')
    // (Ended by the browser itself while the wave ran: the old page has gone all the same.)
    if (phase === 'run') leave()
  }
  const run = () => {
    runAt = performance.now()
    breakFrom = now.gather
    phase = 'run'
  }
  /** The wave over the page that is there, with no old page to carry: the new one took too long, or the browser gave no transition. */
  const alone = (changed: Promise<unknown>) =>
    changed.catch(() => {}).then(() => {
      leave()
      two = false
      take(0, 'content')
      requestAnimationFrame(run)
    })
  const turn = () => {
    phase = 'turn'
    // The page under the lean is about to be another page: its picture stays as it is.
    lean?.still()
    take(0, 'content')
    document.body.appendChild(canvas)
    unname(unnamed)
    root.setAttribute('data-sweep', '')
    // What a ring comes out from under is a layer of its own, over the wave.
    if (over) keep?.setAttribute('data-sweep-kept', '')
    let changed: Promise<unknown> = Promise.resolve()
    let late = false
    const vt = document.startViewTransition(async () => {
      changed = Promise.resolve().then(change)
      late = !(await Promise.race([changed.then(() => true, () => true), wait(FREEZE).then(() => false)]))
      // The new page is there, under the browser's picture of the old one: its own picture is taken now.
      if (!late) {
        two = take(1, 'revealed')
        unname(unnamed)
      }
    })
    transition = vt
    vt.finished.catch(() => {}).then(settle)
    vt.ready.then(
      () => {
        if (late) {
          vt.skipTransition()
          void alone(changed)
          return
        }
        // What the ring came out from under goes once the ring has left it behind (the picture
        // of it, that is: a new page that still has it shows it as it is).
        if (over) {
          try {
            keptFade = root.animate({ opacity: [1, 0] }, { duration: 1000, fill: 'both', easing: 'linear', pseudoElement: '::view-transition-old(sweep-keep)' })
            keptFade.pause()
          } catch {}
        }
        for (const type of INPUT) addEventListener(type, release_, { capture: true, passive: true })
        run()
      },
      () => void alone(changed),
    )
  }

  const finish = () => {
    lean?.end()
    lean = null
    sunk.end()
    transition?.skipTransition()
    uncut()
    if (!renderer.lost) renderer.clear()
    canvas.remove()
    playing = false
    giveBack()
  }
  // (The page is given the time it takes to lean in, however soon the work is done.)
  Promise.all([work, wait(plain ? 0 : S.gather)]).then(after).then(
    () => {
      readyAt = performance.now()
      snapFrom = now.gather
      phase = 'snap'
    },
    // The work failed: the page is let go and nothing turns.
    finish,
  )

  /** The farthest corner of what the ring came out from under, from the ring's middle (CSS px). */
  const farthest = over ? Math.max(...[over.left, over.right].flatMap((x) => [over.top, over.bottom].map((y) => Math.hypot(x - (over.left + over.width / 2), y - (over.top + over.height / 2))))) : 0

  engine.drive(() => {
    if (!playing) return false
    const time = performance.now()
    let { gather, haze } = now
    if (plain && phase === 'snap') {
      turn()
      return true
    }
    if (plain && phase === 'waiting') return true
    if (phase === 'waiting' || phase === 'snap') {
      // (Over the beat as well: the page must not stand still while the blow waits.)
      const pull = clamp((time - began) / (S.gather + S.beat))
      // The page goes on leaning in after the slide has ended, from where the slide left it on
      // to `hold`, faster as it goes; a slide that took it further keeps it there.
      gather = leanFrom + Math.max(0, S.hold - leanFrom) * ease(pull) * pull
      haze = hazeFrom
      if (phase === 'snap') {
        // The blow: the rest of the way in to `strike`, in a share of `snap` (less from where the lean already is).
        const top = Math.max(S.strike, snapFrom)
        const length = top > 0 ? S.snap * (1 - snapFrom / top) : 0
        const blow = length > 0 ? clamp((time - readyAt) / length) : 1
        gather = snapFrom + (top - snapFrom) * land(blow)
        haze = hazeFrom + (1 - hazeFrom) * ease(blow)
        if (blow >= 1) {
          now = { gather, haze }
          lean?.lean(gather, haze)
          sunk.to(gather)
          turn()
          return true
        }
      }
    } else if (phase === 'run') {
      if (renderer.lost) {
        finish()
        return false
      }
      const since = time - runAt
      const p = clamp(since / (total * 1000))
      // The wave leaves and the page is let go: what the blow drew in springs back as the front opens.
      // (A ring out of a slide leaves at once: its `anticipation` is 0. A wave that gathers first has no lean to let go.)
      const go = Math.max(0, 1 - Math.max(0, since - style.anticipation * 1000) / Math.max(1, S.letGo)) ** 2
      gather = breakFrom * go
      haze = Math.min(1, breakFrom) * go
      if (p >= 1) {
        finish()
        return false
      }
      waveFront(p, src, vw, vh, style, null, front)
      if (transition) {
        // Nothing of the old page is left on the screen: the transition ends, and the lean with it.
        if (front.hasCleared) leave()
        else if (w.cut) {
          w.cut[0].style.clipPath = ahead()
          const box = lean?.canvas.getBoundingClientRect()
          w.cut[1].style.clipPath = box ? ahead(box.left, box.top) : ''
        }
        if (keptFade) keptFade.currentTime = ease(clamp((front.radius * k - farthest - 24) / (0.3 * H))) * 1000
      }
      let count = 0
      for (const particle of particles) {
        particleAt(particle, front, src, style, spot)
        if (spot.a <= 0.002) continue
        dots.data[count * 3] = spot.x
        dots.data[count * 3 + 1] = spot.y
        dots.data[count * 3 + 2] = Math.floor(particle.size * 10) + Math.min(spot.a, 0.999)
        count++
      }
      dots.count = count
      renderer.setSize(vw, vh)
      renderer.setBlur(style.blur)
      renderer.render(front, style, rimLumps(p * total, vw, vh, 0, style.rimPulse), dots, { floor: 0, gain: 1, round: true, same: !two, light, release: two ? release : 0 })
    }
    now = { gather, haze }
    lean?.lean(gather, haze)
    sunk.to(gather)
    return true
  })
  return true
}

const ease = (t: number) => t * t * (3 - 2 * t)
/** A blow: fastest as it starts, slowing as it lands. */
const land = (t: number) => 1 - (1 - t) ** 3
/** A hex colour as the shader takes it. */
const rgb = (hex: string) => {
  const h = hex.replace('#', '')
  const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16) || 0
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255] as const
}
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** A press that ended the transition landed on its pictures: it is handed on to what was under it. */
function handOn(press: PointerEvent) {
  const onClick = (event: MouseEvent) => {
    stop()
    if (event.target !== document.documentElement) return
    const target = document.elementFromPoint(press.clientX, press.clientY)
    if (!(target instanceof HTMLElement) || target === document.documentElement) return
    event.stopImmediatePropagation()
    target.closest<HTMLElement>('a[href], button, input, select, textarea, summary, [tabindex]')?.focus({ preventScroll: true })
    target.click()
  }
  const timer = setTimeout(() => stop(), 1500)
  const stop = () => {
    clearTimeout(timer)
    removeEventListener('click', onClick, true)
  }
  addEventListener('click', onClick, true)
}

/**
 * A veil for the old page: clear behind the band's crest, whole ahead of it, and running from one
 * to the other over `zone` either side of the crest, along the band's own curve (its ends trail
 * its middle by `lag`). It is a picture, laid over a layer of the view transition as its mask and
 * moved with the band: a mask can be soft, which a clip cannot. `length` is how long it is along
 * the travel and `crest` where the middle of the band's crest is in it (CSS px); it is as wide as
 * the screen. Drawn small, and stretched: nothing in it is sharp. `null` where it cannot be made.
 */
function veilOf({ zone, along, lag, center, sideways, far }: { zone: number; along: number; lag: number; center: number; sideways: boolean; far: boolean }) {
  /** CSS px to one of its own, along the travel, and how many it has across. */
  const coarse = 4
  const across = 96
  const crest = lag + zone
  // (Past the ramp it is whole for a screen and a half: wherever the band is, it reaches the far side.)
  const rows = Math.ceil((crest + zone + 1.5 * along) / coarse)
  const length = rows * coarse
  const canvas = document.createElement('canvas')
  canvas.width = sideways ? rows : across
  canvas.height = sideways ? across : rows
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const picture = ctx.createImageData(canvas.width, canvas.height)
  for (let i = 0; i < across; i++) {
    const cc = clamp(((i + 0.5) / across - center) / 0.5, -1, 1)
    const front = crest - lag * cc * cc
    for (let j = 0; j < rows; j++) {
      const t = clamp(((j + 0.5) * coarse - front + zone) / (2 * zone))
      const row = far ? rows - 1 - j : j
      picture.data[(sideways ? i * canvas.width + row : row * canvas.width + i) * 4 + 3] = Math.round(255 * t * t * (3 - 2 * t))
    }
  }
  ctx.putImageData(picture, 0, 0)
  const url = canvas.toDataURL('image/png')
  // Read once now, so that it is there when the transition asks for it (a mask that has not
  // been read yet hides its layer). Kept for as long as the turn has it.
  const read = new Image()
  read.src = url
  read.decode?.().catch(() => {})
  return { url, length, crest, read }
}

let playing = false

/** Whether a sweep can play here and now: not on a hidden page, not under reduced motion, and with view transitions. */
const canSweep = () => typeof document !== 'undefined' && !document.hidden && typeof document.startViewTransition === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * The page's lean towards a point, around what was pressed. That one is left as it is, live, and
 * is not in the picture of the page either: nothing of it is read (the page is read further out
 * from a point inside it), and what turns inside it (the slide's spinner runs all the time,
 * unseen) would have the picture taken again every 120 ms.
 */
const leanAround = (at: { x: number; y: number }, span: number | undefined, keep: Element | undefined, above?: number) =>
  leanPage(at, { span: span ?? Math.min(innerWidth, innerHeight), keep, soft: roomOf(keep), above, skip: keep && ((element) => element === keep) })

/**
 * The room a box marked `data-sweep-keep` leaves around its control: its narrowest padding, in
 * CSS px. The picture of the leaning page fades out over it, from the box's edge inwards, so the
 * light a thumb that ended in success casts past its edge (its halo reaches some 70 px) fades
 * with it: a box cannot always be that roomy (a line of text stands right above the slide), and
 * the picture's edge would cut the light off on a line, plain on a dark page. The control itself
 * (no box) has no room, and its picture ends at its edge as before.
 */
const roomOf = (keep: Element | undefined) => {
  if (!keep?.hasAttribute('data-sweep-keep')) return 0
  const style = getComputedStyle(keep)
  return Math.max(0, Math.min(parseFloat(style.paddingTop), parseFloat(style.paddingRight), parseFloat(style.paddingBottom), parseFloat(style.paddingLeft)) || 0)
}

/**
 * What was pressed goes in with the page (`SWEEP.sink`): it is left out of the page's picture, so
 * the lean cannot draw it in, and it is scaled towards the point instead, by as much as the page
 * at the point is (read `GATHER.pull` of its distance further out for a lean of 1). Only what the
 * sweep adds to the lean counts: where a slide's pull left the page (`from`) it is as it was.
 */
function sinking(keep: Element | undefined, point: { x: number; y: number }, sink: number, from: number) {
  const el = sink > 0 && keep instanceof HTMLElement ? keep : null
  if (!el) return { to: (_gather: number) => {}, end: () => {} }
  const box = el.getBoundingClientRect()
  const was = { origin: el.style.transformOrigin, transform: el.style.transform }
  el.style.transformOrigin = `${point.x - box.left}px ${point.y - box.top}px`
  return {
    to: (gather: number) => void (el.style.transform = `scale(${(1 / (1 + sink * GATHER.pull * Math.max(0, gather - from))).toFixed(4)})`),
    end: () => {
      el.style.transformOrigin = was.origin
      el.style.transform = was.transform
    },
  }
}

/** The lean a slide has the page in before its sweep: how far in, and how soft. `sweepPage` takes it from there. */
type Pulled = { lean: PageLean; gather: number; haze: number }
let pulled: Pulled | null = null

export type SweepOptions = {
  /** What the page leans in towards: a point of the viewport, CSS px. */
  at: { x: number; y: number }
  /** The element that was pressed: it is left as it is while the page leans in around it. */
  keep?: Element
  /**
   * What a ring (`from: 'center'`) comes out from under: the band is drawn around it, not over
   * it, and it stays in front until the ring has left it behind. Default: `keep`. `null`: nothing
   * is kept clear of the ring, and it crosses what was pressed as it crosses the page. That is for
   * glass the page shows through: kept clear, it would be a hole of the page's colour in the band.
   */
  under?: Element | null
  /** How far the lean reaches, as `leanPage` takes it (CSS px; default: the shorter side of the screen). */
  span?: number
  /** A line of the viewport the lean does not reach above (CSS px from its top), as `leanPage` takes it: what runs by itself up there is left alone. */
  above?: number
  /** Where the band comes from: a side of the screen, or `center`, a ring that opens from `at`. Default: `SWEEP.from`. */
  from?: SweepFrom
  /**
   * Four colours of your own (hex), from the back of the band's wake to its front (deep, vivid,
   * light, pale); `null` is the kit's palette. Default: `SWEEP.colors`.
   */
  colors?: readonly string[] | null
    /**
   * Numbers of `SWEEP` for this turn alone: a turn that is not the app's usual one (a quick one,
   * a palette of its own) without touching `SWEEP`. `from` and `colors` above win over it.
   */
  tune?: Partial<typeof SWEEP>
  /**
   * What the page waits on, as it is: the wave gathers and leaves when it settles. (Where the
   * page leans in first, after a slide's pull or under the band, it leans for as long as this
   * takes, `SWEEP.gather` ms at the least, so that the lean is seen however soon the work is done.)
   */
  work: Promise<unknown>
  /** Turns the page. It runs inside the view transition, so what it returns is waited for (200 ms at most). */
  change: () => unknown
}

/**
 * Turns the page behind a band. `false` when nothing plays (reduced motion, no WebGL, no view
 * transitions, a hidden page, or a sweep already on the screen): `change` is not called then.
 */
export function sweepPage({ at: point, keep, under = keep, span, above, tune, work, change, ...own }: SweepOptions): boolean {
  /** The numbers of this turn: `SWEEP`'s, with what this call brings of its own. */
  const S = { ...SWEEP, ...tune }
  const from = own.from ?? S.from
  const given = own.colors !== undefined ? own.colors : S.colors
  // A slide may have the page leaning already: that lean is this sweep's from here on.
  const taken = pulled
  pulled = null
  const engine = canSweep() && !playing ? getGlassEngine() : null
  // The wave, where it can be drawn (WebGL2); the band where it cannot.
  const w = engine && S.look === 'wave' ? waveOf() : null
  if (engine && w) return turnBehindWave({ point, keep, under, span, above, work, change, S, from, colors: given?.length ? given : null, taken, engine, w })
  const b = engine && bandOf()
  if (!engine || !b) {
    taken?.lean.end()
    return false
  }
  playing = true
  // What was pressed takes no second press until the turn is over. (It gets the focus back if it had it.)
  const pressed = keep instanceof HTMLElement ? keep : null
  const focused = pressed?.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null
  if (pressed) pressed.inert = true
  const { canvas, gl, at } = b
  const root = document.documentElement
  const W = innerWidth
  const H = innerHeight
  const dpr = Math.min(2, devicePixelRatio || 1)

  // (A lean that a scroll ended on the way has left the page: the sweep starts one of its own, flat.)
  const held = taken?.lean.canvas.isConnected ? taken : null
  let lean: PageLean | null = held ? held.lean : leanAround(point, span, keep, above)
  const leanFrom = held?.gather ?? 0
  const hazeFrom = held?.haze ?? 0
  const sunk = sinking(keep, point, S.sink, leanFrom)
  /** The work is done: the blow waits a beat (`SWEEP.beat`), for the success to show on what was pressed. */
  const after = () => (S.beat > 0 ? wait(S.beat) : undefined)

  // Where the band comes from. A band is measured along the side it crosses (top and bottom: the
  // screen's height, left and right: its width), a ring in screen heights out from the point.
  const colors = given?.length ? given : null
  const ring = from === 'center'
  const sideways = from === 'left' || from === 'right'
  const far = from === 'bottom' || from === 'right'
  /** How long the band is still seen behind its crest: until its edge is under a hundredth. */
  const waked = S.wake > 0 && !!colors
  // (With a wake it goes on until the colour on the last edge has gone: that colour ages by how far behind the front it is.)
  const linger = Math.max(0.2, S.linger)
  const tail = waked ? linger : Math.max(0.2, Math.sqrt(4.6 / S.tight))
  /** The farthest corner of the screen from the point, in screen heights. */
  const reach = Math.hypot(Math.max(point.x, W - point.x), Math.max(point.y, H - point.y)) / H
  // The crest's travel: a band starts off the screen and goes on past the other side, its
  // trailing ends with it; a ring opens from nothing and goes on past the farthest corner.
  const travel = ring ? { start: 0, end: reach + tail } : { start: -0.2, end: 1 + tail + S.curve }
  const center = clamp(sideways ? point.y / H : point.x / W)
  /** A place of the screen, from how far across the band it is and how far along its travel. */
  const place = (across: number, along: number): [number, number] => {
    const a = far ? 1 - along : along
    return sideways ? [a * W, across * H] : [across * W, a * H]
  }
  /** What is still ahead of the band at `k` of its travel, as a polygon of the screen (moved by dx, dy for a layer that is not at its corner). */
  const ahead = (k: number, dx = 0, dy = 0) => {
    const pos = travel.start + (travel.end - travel.start) * k
    const points: string[] = []
    const add = (x: number, y: number) => points.push(`${(x - dx).toFixed(1)}px ${(y - dy).toFixed(1)}px`)
    if (ring) {
      // The screen with a hole in it: its corners, then round the ring.
      const corners = [[-0.02, -0.02], [1.02, -0.02], [1.02, 1.02], [-0.02, 1.02], [-0.02, -0.02]]
      for (const [x, y] of corners) add(x * W, y * H)
      for (let i = 0; i <= 48; i++) {
        const turn = (i / 48) * Math.PI * 2
        add(point.x + Math.cos(turn) * pos * H, point.y + Math.sin(turn) * pos * H)
      }
      return `polygon(evenodd, ${points.join(', ')})`
    }
    for (let i = 0; i <= 32; i++) {
      const u = -0.02 + (1.04 * i) / 32
      const cc = clamp((u - center) / 0.5, -1, 1)
      add(...place(u, pos - S.curve * cc * cc))
    }
    add(...place(1.02, pos + 3))
    add(...place(-0.02, pos + 3))
    return `polygon(${points.join(', ')})`
  }
  /**
   * The old page runs into the new one under the band (`soft`): this far either side of the
   * crest, in CSS px. glimm's own: 1.2 half-widths of the band, a half-width being half the
   * travel over the root of `tight`. A band from a side only: a ring cuts.
   */
  const along = sideways ? W : H
  const zone = ring ? 0 : (Math.max(0, S.soft) * 0.5 * along) / Math.sqrt(S.tight)
  const veil = zone > 0 ? veilOf({ zone, along, lag: S.curve * along, center, sideways, far }) : null
  /** The band's front has left the screen from here on: nothing of the old page is left. */
  const gone = ((ring ? reach : 1 + S.curve + zone / along) - travel.start) / (travel.end - travel.start)

  canvas.width = Math.round(W * dpr)
  canvas.height = Math.round(H * dpr)
  // As large as the window, scrollbars included (`100%` of a fixed box leaves a classic scrollbar
  // out): a band squeezed into less would stand a few pixels off everything measured on the page.
  canvas.style.width = `${W}px`
  canvas.style.height = `${H}px`
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.uniform2f(at.uRes, canvas.width, canvas.height)
  gl.uniform1f(at.uTight, S.tight)
  gl.uniform2f(at.uTravel, travel.start, travel.end)
  gl.uniform1f(at.uHue, b.hue)
  gl.uniform1f(at.uBrightness, root.getAttribute('data-theme') === 'dark' ? S.dim : S.brightness)
  gl.uniform1f(at.uSwell, S.swell)
  gl.uniform1f(at.uCurve, S.curve)
  gl.uniform1f(at.uCenter, center)
  gl.uniform1f(at.uFrom, FROM.indexOf(from))
  gl.uniform2f(at.uOrigin, point.x * dpr, point.y * dpr)
  gl.uniform1f(at.uEdge, S.edge * dpr)
  gl.uniform1f(at.uTones, S.tones)
  gl.uniform1f(at.uWake, S.wake * dpr)
  gl.uniform1f(at.uLine, Math.max(0.5, S.line) * dpr)
  gl.uniform1f(at.uDots, S.dots)
  gl.uniform1f(at.uDpr, dpr)
  gl.uniform1f(at.uLinger, linger)
  // A ring comes out from under what was pressed. That one is kept clear of the band until the
  // ring's front is well past it: from `passed[0]` to `passed[1]` of the travel, it goes.
  const over = ring && under ? under.getBoundingClientRect() : null
  /** Where it is now: the page that comes may have it at another size (a button with another label). Gone, it is kept clear where it was. */
  const clear = () => {
    const box = under?.isConnected ? under.getBoundingClientRect() : null
    if (!under || !box || box.width <= 0) return
    const corner = Math.min(box.width / 2, box.height / 2, parseFloat(getComputedStyle(under).borderTopLeftRadius) || 0)
    gl.uniform4f(at.uUnder, (box.left + box.width / 2) * dpr, (box.top + box.height / 2) * dpr, (box.width / 2) * dpr, (box.height / 2) * dpr)
    gl.uniform1f(at.uUnderR, corner * dpr)
  }
  gl.uniform4f(at.uUnder, 0, 0, 0, 0)
  if (over) clear()
  const farthest = over ? Math.max(Math.hypot(over.left - point.x, over.top - point.y), Math.hypot(over.right - point.x, over.top - point.y), Math.hypot(over.left - point.x, over.bottom - point.y), Math.hypot(over.right - point.x, over.bottom - point.y)) : 0
  const passed = [(farthest + 24) / (travel.end * H), (farthest + 24) / (travel.end * H) + 0.3 / travel.end].map((v) => clamp(v, 0, 0.98))
  const kept = (progress: number) => 1 - ease(clamp((progress - passed[0]) / Math.max(0.001, passed[1] - passed[0])))
  gl.uniform1f(at.uStops, colors ? 1 : 0)
  if (colors) for (let i = 0; i < 4; i++) gl.uniform3f(at[`uC${i}`], ...rgb(colors[i % colors.length]))
  const { a, b: pb, c, d } = S.palette
  gl.uniform3f(at.uPalA, a[0], a[1], a[2])
  gl.uniform3f(at.uPalB, pb[0], pb[1], pb[2])
  gl.uniform3f(at.uPalC, c[0], c[1], c[2])
  gl.uniform3f(at.uPalD, d[0], d[1], d[2])
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  document.body.appendChild(canvas)

  /**
   * The page goes all the way in while it waits (`hold` is no less than `strike`: glimm's
   * `anticipate`). Nothing is left for a blow, so the ring softens and the band comes up to its
   * strength with the lean itself, not with the blow.
   */
  const whole = S.hold >= S.strike
  /** waiting: the work runs · snap: it is done, the lean goes all the way in · turn: the browser is swapping the pages · run: the band crosses. */
  let phase: 'waiting' | 'snap' | 'turn' | 'run' = 'waiting'
  const began = performance.now()
  let readyAt = 0
  let snapFrom = 0
  let runAt = 0
  let rampFrom = 1
  let breakFrom = 1
  let now = { gather: leanFrom, haze: hazeFrom, progress: 0, strength: 0 }

  let transition: ViewTransition | null = null
  let clips: Animation[] = []
  /** What carries a view transition name of its own, on either page (`unname`). */
  const unnamed = new Set<Element>()
  /**
   * The old page goes, and the lean with it, however far in the page still is: the lean is a
   * picture of the old page, and only the transition's cut keeps the new page clear of it. (A page
   * let go slowly, over longer than the band takes to cross, stood over the new one until it was flat.)
   */
  const leave = () => {
    transition?.skipTransition()
    lean?.end()
    lean = null
  }
  const release = (event: Event) => {
    leave()
    if (event instanceof PointerEvent && event.isPrimary && event.button === 0) handOn(event)
  }
  /** The transition is over: its pictures have gone, and the page is the page again. */
  const settle = () => {
    transition = null
    for (const clip of clips) clip.cancel()
    clips = []
    for (const type of INPUT) removeEventListener(type, release, true)
    root.removeAttribute('data-sweep')
    rename(unnamed)
    keep?.removeAttribute('data-sweep-kept')
    // (Ended by the browser itself while the band ran: the old page has gone all the same.)
    if (phase === 'run') leave()
  }
  const run = () => {
    runAt = performance.now()
    rampFrom = now.strength
    breakFrom = now.gather
    phase = 'run'
  }
  /** The pages are swapped inside a view transition, and the band runs once its pictures are up. */
  const turn = () => {
    phase = 'turn'
    // The page under the lean is about to be another page: its picture stays as it is.
    lean?.still()
    unname(unnamed)
    root.setAttribute('data-sweep', '')
    // What a ring comes out from under is a layer of its own, over the band.
    if (over) keep?.setAttribute('data-sweep-kept', '')
    let changed: Promise<unknown> = Promise.resolve()
    let late = false
    const vt = document.startViewTransition(async () => {
      changed = Promise.resolve().then(change)
      late = !(await Promise.race([changed.then(() => true, () => true), wait(FREEZE).then(() => false)]))
      if (!late) unname(unnamed)
    })
    transition = vt
    vt.finished.catch(() => {}).then(settle)
    vt.ready.then(
      () => {
        // A page that took too long is not waited for under a still picture: the band runs over it
        // once it is there, with no pictures to cut, so the lean goes as the page comes.
        if (late) {
          vt.skipTransition()
          changed.catch(() => {}).then(() => {
            leave()
            requestAnimationFrame(run)
          })
          return
        }
        const clip = (pseudoElement: string, dx = 0, dy = 0) => {
          try {
            const animation = root.animate({ clipPath: [ahead(0, dx, dy), ahead(1, dx, dy)] }, { duration: 1000, fill: 'both', easing: 'linear', pseudoElement })
            animation.pause()
            clips.push(animation)
          } catch {}
        }
        /** The same, as a dissolve: the veil lies over the layer and travels with the band. */
        const fade = (pseudoElement: string, dx = 0, dy = 0) => {
          if (!veil) return false
          try {
            // Where the veil's first row is along the travel (CSS px from the side the band leaves), and from that, where its corner is.
            const corner = (k: number) => {
              const a0 = (travel.start + (travel.end - travel.start) * k) * along - veil.crest
              const from0 = far ? along - a0 - veil.length : a0
              return sideways ? `${(from0 - dx).toFixed(1)}px ${-dy}px` : `${-dx}px ${(from0 - dy).toFixed(1)}px`
            }
            const size = sideways ? `${veil.length}px ${H}px` : `${W}px ${veil.length}px`
            const image = `url("${veil.url}")`
            const animation = root.animate(
              { maskImage: [image, image], maskSize: [size, size], maskRepeat: ['no-repeat', 'no-repeat'], maskPosition: [corner(0), corner(1)] },
              { duration: 1000, fill: 'both', easing: 'linear', pseudoElement },
            )
            animation.pause()
            clips.push(animation)
            return true
          } catch {
            return false
          }
        }
        const cut = (pseudoElement: string, dx = 0, dy = 0) => void (fade(pseudoElement, dx, dy) || clip(pseudoElement, dx, dy))
        cut('::view-transition-old(root)')
        // The lean is a picture of the old page too, and is cut where the old page is.
        const box = lean?.canvas.getBoundingClientRect()
        if (box) cut('::view-transition-new(sweep-lean)', box.left, box.top)
        // What the ring came out from under goes once the ring has left it behind (the picture
        // of it, that is: a new page that still has it shows it as it is).
        if (over) {
          try {
            const fade = root.animate({ opacity: [1, 1, 0, 0], offset: [0, passed[0], passed[1], 1] }, { duration: 1000, fill: 'both', easing: 'linear', pseudoElement: '::view-transition-old(sweep-keep)' })
            fade.pause()
            clips.push(fade)
          } catch {}
        }
        for (const type of INPUT) addEventListener(type, release, { capture: true, passive: true })
        run()
      },
      // No transition after all (the browser skipped it): the band still runs, over the new page.
      () =>
        changed.catch(() => {}).then(() => {
          leave()
          run()
        }),
    )
  }

  const finish = () => {
    lean?.end()
    lean = null
    sunk.end()
    transition?.skipTransition()
    canvas.remove()
    playing = false
    if (pressed) {
      pressed.inert = false
      if (focused?.isConnected && document.activeElement === document.body) focused.focus({ preventScroll: true })
    }
  }
  // (The page is given the time it takes to lean in, however soon the work is done.)
  Promise.all([work, wait(S.gather)]).then(after).then(
    () => {
      readyAt = performance.now()
      snapFrom = now.gather
      phase = 'snap'
    },
    // The work failed: the page is let go and nothing turns.
    finish,
  )

  engine.drive(() => {
    if (!playing) return false
    const time = performance.now()
    let { gather, haze, progress, strength } = now
    /** The crest that leaves the slide: how far out it is, as a share of the lean's field, and how strong. */
    let crest = { along: 0, ring: 0 }
    if (phase === 'waiting' || phase === 'snap') {
      // (Over the beat as well: the page must not stand still while the blow waits.)
      const pull = clamp((time - began) / (S.gather + S.beat))
      // The page goes on leaning in after the slide has ended, from where the slide left it on
      // to `hold`, faster as it goes; a slide that took it further keeps it there.
      gather = leanFrom + Math.max(0, S.hold - leanFrom) * ease(pull) * pull
      haze = whole ? Math.max(hazeFrom, Math.min(1, gather)) : hazeFrom
      strength = (whole ? 1 : 0.55) * ease(pull)
      progress = S.peek * ease(pull)
      if (phase === 'snap') {
        // The blow: the rest of the way in to `strike`, in a share of `snap` (less from where the lean already is).
        const top = Math.max(S.strike, snapFrom)
        const length = top > 0 ? S.snap * (1 - snapFrom / top) : 0
        const k = length > 0 ? clamp((time - readyAt) / length) : 1
        gather = snapFrom + (top - snapFrom) * land(k)
        haze = hazeFrom + (1 - hazeFrom) * ease(k)
        strength = Math.max(strength, ease(k))
        if (k >= 1) turn()
      }
    } else if (phase === 'run') {
      const since = time - runAt
      const k = clamp(since / S.run)
      const go = Math.max(0, 1 - since / S.release) ** 2
      gather = breakFrom * go
      haze = Math.min(1, breakFrom) * go
      // The blow lands: a crest leaves the slide as the page is let go, on a gather's own curves.
      const r = S.rippleRun > 0 ? clamp(since / S.rippleRun) : 1
      crest = { along: GATHER.peek + (1 - GATHER.peek) * (1 - (1 - r) ** 2.4), ring: S.ripple * (1 - r) ** 1.2 * ease(clamp(since / S.ramp)) }
      progress = S.peek + (1 - S.peek) * (1 - (1 - k) ** 2.4)
      // A crest fades all the way along; a front with a wake stays whole while it crosses, and goes at the end.
      strength = (waked ? 1 - ease(clamp((k - 0.7) / 0.3)) : (1 - k) ** 1.2) * (rampFrom + (1 - rampFrom) * ease(clamp(since / S.ramp)))
      // (A page that has been let go keeps its lean, flat, for as long as the transition is up:
      // the lean is one of its layers, and a layer taken out of the page ends the whole transition
      // there and then.)
      for (const clip of clips) clip.currentTime = clamp(progress) * 1000
      // Nothing of the old page is left on the screen: the transition ends, and the lean with it.
      if (transition && progress >= gone) leave()
      if (k >= 1) {
        finish()
        return false
      }
    }
    now = { gather, haze, progress, strength }
    lean?.lean(gather, haze)
    sunk.to(gather)
    lean?.ripple(crest.along, crest.ring)
    gl.uniform1f(at.uTime, (time - b.born) / 1000)
    gl.uniform1f(at.uProgress, progress)
    gl.uniform1f(at.uAlpha, clamp(strength * S.alpha, 0, 1.5))
    gl.uniform1f(at.uUnderA, phase === 'run' ? kept(progress) : 1)
    gl.uniform1f(at.uDusk, clamp(S.dusk) * clamp(gather))
    if (over) clear()
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    return true
  })
  return true
}

/**
 * What a sweep from a control is given: the point the page leans in towards, what is left as it
 * is, and how far the lean reaches. The page leans in towards where the band comes from, so that
 * the bend and the light are one thing: for a band from a side, the place on that side of the
 * screen in line with the control (the band's middle, the first of it to come, is in line with it
 * too); for a ring, the control's middle, or the far end of a slide's track, where the slide
 * ended. A ring comes out from under the control itself, or from under a slide's thumb: its track
 * has drawn in around the thumb by then, and a band kept clear of where the track was would show
 * its shape. What is left as it is, is the control, or the box around it marked
 * `data-sweep-keep`: glass reaches past its host (a held thumb's shadow falls under the track),
 * and the picture of the page, which lies over everything, would cut it off at the host's edge.
 * The lean stays under anything above the control that is marked `data-sweep-above` (a band from
 * the top is leaned towards from under it, and a ring's reach stops short of it): what runs by
 * itself up there (a marquee) would stand still in a picture, and have it taken again and again.
 * `from` is where the band will come from, when it is not `SWEEP.from`.
 */
export function sweepFrom(control: Element, from: SweepFrom = SWEEP.from): Pick<SweepOptions, 'at' | 'keep' | 'under' | 'span' | 'above' | 'from'> {
  const box = control.getBoundingClientRect()
  const ended = from === 'center' && control.matches('[role="slider"]')
  const middle = { x: ended ? box.right - box.height / 2 : box.left + box.width / 2, y: box.top + box.height / 2 }
  let above = 0
  for (const marked of document.querySelectorAll('[data-sweep-above]')) above = Math.max(above, marked.getBoundingClientRect().bottom)
  /** The line the lean stays under: the bottom of what is marked above the control. */
  const over = above < middle.y ? above : 0
  const at = from === 'top' ? { x: middle.x, y: over } : from === 'bottom' ? { x: middle.x, y: innerHeight } : from === 'left' ? { x: 0, y: middle.y } : from === 'right' ? { x: innerWidth, y: middle.y } : middle
  // (A ring's lean ends short of that line. A side's is as wide as the screen is short, and is cut at the line.)
  const reach = from === 'center' && above < middle.y ? (middle.y - above) / GATHER.reach : Infinity
  const under = (ended && control.querySelector('[data-glass-slide="disc"]')) || control
  return { at, keep: control.closest('[data-sweep-keep]') ?? control, under, span: Math.min(innerWidth, innerHeight, reach), above: over, from }
}

/**
 * What a sweep makes the first time it plays, made ahead of it while the page is idle: the lean's
 * context, program and first picture of the page, and the wave's four programs (the band's one,
 * where the band is the look). Made as they are first needed they are made in the middle of the
 * gesture, a shader at a time, on frames in which the thumb is moving: the first pull of a slide
 * then stops twice, once as the thumb leaves and once as it arrives. `control` is what will be
 * pressed (the lean is warmed around it as `sweepFrom` gives it), `from` as `pullPage` takes it.
 * One step per idle period, so a press is never kept waiting for more than one. Returns what
 * stops it. `pullPage` calls it, `SWEEP.warm` ms after it is called itself (0: never).
 */
export function warmSweep(control?: Element, from: SweepFrom = SWEEP.from): () => void {
  if (typeof window === 'undefined') return () => {}
  let timer = 0
  let idle = 0
  let stopped = false
  const steps: (() => void)[] = [
    () => {
      if (!control?.isConnected) return
      const { at, keep, span, above } = sweepFrom(control, from)
      warmLean(at, { span: span ?? Math.min(innerWidth, innerHeight), keep, soft: roomOf(keep), above, skip: keep && ((element) => element === keep) })
    },
    () => void (SWEEP.look === 'wave' && waveOf() ? null : bandOf()),
  ]
  const next = () => {
    if (stopped) return
    // (Not under a sweep, a lean or a hidden page: those have, or need, what this would make.)
    const step = !playing && !pulled && canSweep() && getGlassEngine() ? steps.shift() : undefined
    if (!step) return
    try {
      step()
    } catch {}
    if (steps.length) later()
  }
  const later = () => {
    if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(next, { timeout: 2000 })
    else timer = window.setTimeout(next, 120)
  }
  later()
  return () => {
    stopped = true
    window.clearTimeout(timer)
    if (idle && typeof cancelIdleCallback === 'function') cancelIdleCallback(idle)
  }
}

/**
 * The page leans in as a slide is pulled, before its sweep: `SWEEP.drag` of the way by the end of
 * the track, back with the thumb when it is let go early. The `sweepPage` that the slide's
 * `onConfirm` calls takes the lean from where the slide left it. `slider` is the slide itself
 * (`role="slider"`): how far along it is, is read from its `aria-valuenow`. `from` is where the
 * band will come from, when it is not `SWEEP.from`. Returns what stops it. Nothing leans where no
 * sweep would play. What the lean and the sweep make the first time is made ahead, once the page
 * has been there for `SWEEP.warm` ms (see `warmSweep`): a press before that makes it as it goes.
 */
export function pullPage(slider: Element, from: SweepFrom = SWEEP.from): () => void {
  /** A finger or a key is down on the slide. */
  let down = false
  let watching = false
  let mine: Pulled | null = null
  let rest = () => {}
  let unwarm = () => {}
  const warming = typeof window !== 'undefined' && SWEEP.warm > 0 ? window.setTimeout(() => void (unwarm = warmSweep(slider, from)), SWEEP.warm) : 0
  const cool = () => {
    window.clearTimeout(warming)
    unwarm()
  }
  const drop = () => {
    if (mine && pulled === mine) {
      pulled = null
      mine.lean.end()
    }
    mine = null
  }
  const step = () => {
    // The sweep has taken the lean: it is no longer this one's to move.
    if (mine && pulled !== mine) mine = null
    else {
      const along = clamp(Number(slider.getAttribute('aria-valuenow')) / 100 || 0)
      // The picture of the page is taken as the thumb first moves, not on the press.
      if (!mine && along > 0 && SWEEP.drag > 0) {
        const { at, keep, span, above } = sweepFrom(slider, from)
        const lean = leanAround(at, span, keep, above)
        if (lean) mine = pulled = { lean, gather: 0, haze: 0 }
        else down = false
      }
      // Let go and back at the start, or ended on the way by a scroll: the page is the page again.
      if (mine && ((along <= 0 && !down) || !mine.lean.canvas.isConnected)) {
        drop()
        down = false
      }
      if (mine) {
        const k = along ** Math.max(0.05, SWEEP.dragCurve)
        mine.gather = SWEEP.drag * k
        mine.haze = SWEEP.dragHaze * k
        mine.lean.lean(mine.gather, mine.haze)
        return true
      }
      if (down) return true
    }
    return (watching = false)
  }
  const press = () => {
    down = true
    cool()
    if (watching || !canSweep() || playing) return
    const engine = getGlassEngine()
    if (!engine) return
    watching = true
    rest = engine.drive(step)
  }
  const lift = () => void (down = false)
  const on = ['pointerdown', 'keydown'] as const
  const off = ['pointerup', 'pointercancel', 'keyup', 'blur'] as const
  for (const type of on) slider.addEventListener(type, press)
  for (const type of off) slider.addEventListener(type, lift)
  return () => {
    for (const type of on) slider.removeEventListener(type, press)
    for (const type of off) slider.removeEventListener(type, lift)
    cool()
    rest()
    drop()
  }
}
