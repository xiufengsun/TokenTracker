import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { isNativeEmbed, isNativeWindowsApp, onNativeSettings, requestNativeSettings, setNativeSetting } from "../../lib/native-bridge.js";
import { retryGlassSurface, useGlassRenderer } from "./glass-health.js";

export const APPEARANCE_KEY = "tokentracker-appearance";
const AppearanceContext = createContext(null);
const KitContext = createContext(null);

function preference(value) {
  return value === "classic" ? "classic" : "glass";
}

function readAppearance() {
  try {
    return preference(localStorage.getItem(APPEARANCE_KEY));
  } catch {
    return "glass";
  }
}

function storeAppearance(next) {
  try {
    localStorage.setItem(APPEARANCE_KEY, next);
  } catch {
    // The current window can still switch appearance in private mode.
  }
}

export function useAppearance() {
  return useContext(AppearanceContext);
}

export function useGlass() {
  return useContext(KitContext);
}

// Settings panels keep their form state while hidden. Do not allocate
// canvases or start a renderer for every hidden panel.
export function GlassScope({ active, children }) {
  const kit = useGlass();
  return <KitContext.Provider value={active ? kit : null}>{children}</KitContext.Provider>;
}

// Replacing the classic input during a slow chunk load would discard focus,
// selection and any in-progress IME composition. Let the current edit finish.
// A tab to another field must not swap that field out either.
function afterEditing(activate) {
  let timer;
  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(check, 0);
  }
  function check() {
    if (document.activeElement?.matches("input, textarea, select, [contenteditable=true]")) {
      document.addEventListener("focusout", schedule, { once: true });
      return;
    }
    activate();
  }
  check();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("focusout", schedule);
  };
}

export function AppearanceProvider({ children }) {
  const [appearance, apply] = useState(readAppearance);
  const [kit, setKit] = useState(null);
  const surfaceReady = useGlassRenderer("surface");
  const native = isNativeEmbed() || isNativeWindowsApp();
  const [waitingForHost, setWaitingForHost] = useState(native);

  const setAppearance = useCallback((value) => {
    const next = preference(value);
    if (next === "glass") retryGlassSurface();
    setWaitingForHost(false);
    apply(next);
    storeAppearance(next);
    if (native) setNativeSetting("appearance", next);
  }, [native]);

  useEffect(() => {
    const onStorage = (event) => {
      if (event.key === APPEARANCE_KEY || event.key === null) apply(preference(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (!native) return undefined;
    // A desktop server can reopen on another loopback port (a new storage origin).
    // New hosts advertise the preference before navigation. Wait for their
    // actual response even on a slow launch. Older hosts may never answer.
    const supportsAppearance = window.__TOKENTRACKER_NATIVE_APPEARANCE__ === true;
    const timeout = supportsAppearance ? undefined : window.setTimeout(() => setWaitingForHost(false), 400);
    const unsubscribe = onNativeSettings(({ appearance: next }) => {
      if (next !== "classic" && next !== "glass") {
        if (!supportsAppearance) setWaitingForHost(false);
        return;
      }
      setWaitingForHost(false);
      apply(next);
      storeAppearance(next);
    });
    requestNativeSettings();
    return () => { window.clearTimeout(timeout); unsubscribe(); };
  }, [native]);

  useEffect(() => {
    if (waitingForHost || appearance !== "glass" || kit || typeof ResizeObserver === "undefined" ||
      typeof IntersectionObserver === "undefined" || typeof window.matchMedia !== "function") return;
    let current = true;
    let cancelActivation;
    // Without WebGL2 the kit itself provides its first-frame CSS controls.
    // A missing chunk (including an old deployment) must leave the app usable.
    import("./glass-kit.js").then(
      async (module) => {
        if (!current) return;
        // Warming the GPU cache is optional. The kit owns its CSS fallback.
        await module.warmGlassShaders(() => current).catch(() => {});
        if (current) cancelActivation = afterEditing(() => setKit(module));
      },
      () => { /* keep the original controls */ },
    );
    return () => { current = false; cancelActivation?.(); };
  }, [appearance, kit, waitingForHost]);

  const activeKit = appearance === "glass" && surfaceReady ? kit : null;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.appearance = activeKit ? "glass" : "classic";
    return () => { delete root.dataset.appearance; };
  }, [activeKit]);

  const value = useMemo(() => ({ appearance, setAppearance }), [appearance, setAppearance]);
  return (
    <AppearanceContext.Provider value={value}>
      <KitContext.Provider value={activeKit}>{children}</KitContext.Provider>
    </AppearanceContext.Provider>
  );
}
