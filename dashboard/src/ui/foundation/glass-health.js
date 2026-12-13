import { useSyncExternalStore } from "react";

// Each renderer owns one off-DOM WebGL canvas. Its loss events do not reach
// document. Keep the user preference intact while selectors and switches
// temporarily fall back to their ordinary, accessible controls.
const listeners = new Set();
const available = { surface: true, controls: true };

export function observeGlassCanvas(canvas, renderer) {
  function update(ready) {
    if (available[renderer] === ready) return;
    available[renderer] = ready;
    for (const notify of listeners) notify();
  }
  canvas.addEventListener("webglcontextlost", () => update(false));
  canvas.addEventListener("webglcontextrestored", () => update(true));
}

function subscribe(notify) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useGlassRenderer(renderer) {
  return useSyncExternalStore(subscribe, () => available[renderer], () => false);
}
