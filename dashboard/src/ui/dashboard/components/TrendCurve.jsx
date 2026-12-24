import React from "react";

// Days as one curve: the 7-day average is the line, each day's own total is the
// pale silhouette behind it. Both use the same axis. `slots` is the width in
// days when the range runs past the last value (the rest of this month).
export function TrendCurve({ values, averages, slots = values.length, max, cursor, onMove, onLeave, onSelect, onStep, label, valueText }) {
  const n = values.length;
  const x = (i) => i + 0.5;
  const y = (value) => 100 - Math.min(value / max, 1) * 100;
  const line = averages.map((value, i) => `${i ? "L" : "M"}${x(i)} ${y(value).toFixed(2)}`).join("");
  const close = `L${x(n - 1)} 100L${x(0)} 100Z`;
  const days = values.map((value, i) => `${i ? "L" : "M"}${x(i)} ${y(value).toFixed(2)}`).join("");
  const gradient = React.useId();
  const dot = cursor ?? n - 1;
  const left = `${(x(dot) / slots) * 100}%`;

  const locate = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const index = Math.min(n - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * slots)));
    return { index, at: (x(index) / slots) * rect.width };
  };
  const locateIndex = (event, index) => ({ index, at: (x(index) / slots) * event.currentTarget.getBoundingClientRect().width });

  return (
    <div
      data-trend-curve=""
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={n - 1}
      aria-valuenow={dot}
      aria-valuetext={valueText(dot)}
      className="relative h-full w-full cursor-crosshair touch-pan-y text-oai-brand-600 dark:text-oai-brand-500"
      onPointerMove={(event) => onMove(event, locate(event))}
      onPointerLeave={onLeave}
      onBlur={onLeave}
      onClick={(event) => onSelect(event, locate(event))}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(event, locateIndex(event, dot));
          return;
        }
        const next = { ArrowLeft: dot - 1, ArrowDown: dot - 1, ArrowRight: dot + 1, ArrowUp: dot + 1, PageDown: dot - 30, PageUp: dot + 30, Home: 0, End: n - 1 }[event.key];
        if (next == null) return;
        event.preventDefault();
        onStep(event, locateIndex(event, Math.min(n - 1, Math.max(0, next))));
      }}
    >
      <svg aria-hidden viewBox={`0 0 ${slots} 100`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={days + close} fill="currentColor" fillOpacity="0.16" />
        <path d={line + close} fill={`url(#${gradient})`} />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      {cursor != null && (
        <span aria-hidden className="absolute inset-y-0 w-px bg-oai-gray-400 dark:bg-oai-gray-500" style={{ left }} />
      )}
      <span
        aria-hidden
        className="absolute size-2.5 -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-white bg-current dark:border-oai-gray-900"
        style={{ left, bottom: `${100 - y(averages[dot])}%` }}
      />
    </div>
  );
}
