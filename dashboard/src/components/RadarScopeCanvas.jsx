import React, { useEffect, useRef } from "react";
import { cn } from "../lib/cn";
import { mountRadarScope, normalizeRadarSettings } from "./radar-scope-engine.js";

/**
 * High-craft dark-surface WebGL2 radar scope matching the React Bits phosphor
 * glow aesthetic: always renders in HDR dark optical mode (5-level bloom,
 * clutter haze, target blips, sweep afterglow, pointer tracking).
 */
export const RadarScopeCanvas = React.memo(function RadarScopeCanvas({
  mode = "sweep",
  speed = 0.9,
  targets = 6,
  tilt = 32,
  scale = 1.48,
  centerX = 0.8,
  centerY = 0.56,
  ringCount = 6,
  spokeCount = 12,
  ticks = true,
  clutter = 0.35,
  glow = 1.15,
  brightness = 1.12,
  gridOpacity = 0.95,
  trail = 0.38,
  grain = 0.025,
  fade = 0.22,
  opacity = 1,
  mouseInteraction = true,
  paused = false,
  className = "",
  style,
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const engineRef = useRef(null);

  const settings = normalizeRadarSettings({
    colorVar: "--radar-phosphor",
    mode,
    speed,
    trail,
    scale,
    ringCount,
    spokeCount,
    ticks,
    targets,
    clutter,
    glow,
    brightness,
    gridOpacity,
    lineWidth: 1.0,
    tilt,
    centerX,
    centerY,
    mouseInteraction,
    intro: true,
    grain,
    fade,
    opacity,
    lightMode: false,
    paused,
  });

  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    const engine = mountRadarScope(containerRef.current, canvasRef.current, settingsRef);
    engineRef.current = engine;
    return () => {
      engine?.destroy();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    engineRef.current?.refresh();
  }, [
    mode,
    speed,
    targets,
    tilt,
    scale,
    centerX,
    centerY,
    ringCount,
    spokeCount,
    ticks,
    clutter,
    glow,
    brightness,
    gridOpacity,
    trail,
    grain,
    fade,
    opacity,
    mouseInteraction,
    paused,
  ]);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={cn("pointer-events-none relative h-full w-full overflow-hidden", className)}
      style={style}
    >
      <canvas ref={canvasRef} className="absolute inset-0 block h-full w-full" />
    </div>
  );
});
