import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { isNativeEmbed, isNativeWindowsApp, onNativeSettings, requestNativeSettings, setNativeSetting } from "../../lib/native-bridge.js";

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

export function AppearanceProvider({ children }) {
  const [appearance, apply] = useState(readAppearance);
  const [kit, setKit] = useState(null);
  const native = isNativeEmbed() || isNativeWindowsApp();
  const [waitingForHost, setWaitingForHost] = useState(native);

  const setAppearance = useCallback((value) => {
    const next = preference(value);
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
    // Wait briefly for a saved classic preference before requesting the GPU chunk.
    // Older shells do not send appearance and should still get the web default.
    const timeout = window.setTimeout(() => setWaitingForHost(false), 400);
    const unsubscribe = onNativeSettings(({ appearance: next }) => {
      setWaitingForHost(false);
      if (next !== "classic" && next !== "glass") return;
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
    // Without WebGL2 the kit itself provides its first-frame CSS controls.
    // A missing chunk (including an old deployment) must leave the app usable.
    import("./glass-kit.js").then(
      (module) => { if (current) setKit(module); },
      () => { /* keep the original controls */ },
    );
    return () => { current = false; };
  }, [appearance, kit, waitingForHost]);

  const activeKit = appearance === "glass" ? kit : null;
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
