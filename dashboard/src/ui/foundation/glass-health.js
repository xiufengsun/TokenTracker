import { useSyncExternalStore } from "react";

// Each renderer owns one off-DOM WebGL canvas. Its loss events do not reach
// document. Keep the user preference intact while selectors and switches
// temporarily fall back to their ordinary, accessible controls.
const listeners = new Set();
const available = { surface: true, controls: true };

function update(renderer, ready) {
  if (available[renderer] === ready) return;
  available[renderer] = ready;
  for (const notify of listeners) notify();
}

export function observeGlassCanvas(canvas, renderer) {
  canvas.addEventListener("webglcontextlost", () => update(renderer, false));
  canvas.addEventListener("webglcontextrestored", () => update(renderer, true));
}

// The surface engine discards its lost context. An explicit opt-in can
// remount its views on a fresh engine even without a restore event.
export function retryGlassSurface() {
  update("surface", true);
}

function subscribe(notify) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useGlassRenderer(renderer) {
  return useSyncExternalStore(subscribe, () => available[renderer], () => false);
}
