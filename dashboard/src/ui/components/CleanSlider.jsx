import React from "react";
import { cn } from "../../lib/cn";

/**
 * CleanSlider — precision hairline range slider following Operate-mode craft:
 * crisp 6px track, exact progress fill, visible keyboard :focus-visible ring
 * tied to the native range input via Tailwind `peer`, and zero layout shift.
 */
export function CleanSlider({
  min = 0,
  max = 100,
  step = 1,
  value,
  onChange,
  disabled = false,
  tone = "neutral",
  ariaLabel,
  className = "",
}) {
  const safeMin = Number(min);
  const safeMax = Number(max);
  const safeVal = Number.isFinite(Number(value)) ? Number(value) : safeMin;
  const span = Math.max(0.0001, safeMax - safeMin);
  const pct = Math.max(0, Math.min(100, ((safeVal - safeMin) / span) * 100));

  const fillClass =
    tone === "emerald"
      ? "bg-emerald-600 dark:bg-emerald-400"
      : "bg-oai-black dark:bg-white";

  const thumbBorderClass =
    tone === "emerald"
      ? "border-emerald-600 dark:border-emerald-300"
      : "border-oai-black dark:border-white";

  return (
    <div
      className={cn(
        "group relative flex h-6 w-full items-center select-none",
        disabled && "pointer-events-none opacity-45",
        className,
      )}
    >
      {/* Native accessible range input placed first so `peer` drives focus-visible */}
      <input
        type="range"
        min={safeMin}
        max={safeMax}
        step={step}
        value={safeVal}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange?.(Number(e.target.value))}
        className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
      />

      {/* Track */}
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-oai-gray-200 dark:bg-oai-gray-800">
        <div
          className={cn("h-full rounded-full transition-[width] duration-75", fillClass)}
          style={{ width: `${pct}%` }}
        />
      </div>

      {/* Thumb */}
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-white shadow-sm transition-transform duration-150 group-hover:scale-110 peer-focus-visible:scale-110 peer-focus-visible:ring-2 peer-focus-visible:ring-oai-brand-500/60 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-white dark:bg-oai-gray-950 dark:peer-focus-visible:ring-offset-oai-gray-900",
          thumbBorderClass,
        )}
        style={{ left: `${pct}%` }}
      />
    </div>
  );
}
