import React, { useId } from "react";
import { TIER_PALETTE } from "./tier-palette";

// Keep only the local asset URLs in the bundle. Collapsed collections need no image downloads.
const artwork = import.meta.glob("../../../../src/lib/wrapped/artwork/*.webp", {
  eager: true,
  import: "default",
  query: "?no-inline",
});
const { silver, bronze } = TIER_PALETTE;
const FACE_RADIUS = 46;

export function AnnualCoin({ design, className = "" }) {
  const id = useId();
  const { path, cx, cy, radius } = design?.emblem || {};
  const src = artwork[`../../../../src/lib/wrapped/artwork/${path}`];
  if (!src || !radius) return null;

  // Align the relief, not the source square. Its engraved date sits outside this crop.
  return (
    <span aria-hidden="true" className={`relative block overflow-hidden rounded-full bg-oai-gray-950 ${className}`}>
      <img
        src={src}
        alt=""
        loading="lazy"
        draggable={false}
        className="absolute left-1/2 top-1/2 max-w-none"
        style={{
          width: `${FACE_RADIUS / radius}%`,
          transform: `translate(-${cx * 100}%, -${cy * 100}%)`,
          clipPath: `circle(${radius * 100}% at ${cx * 100}% ${cy * 100}%)`,
        }}
      />
      <svg viewBox="0 0 100 100" className="absolute inset-0 size-full" fill="none">
        <defs>
          <linearGradient id={id} x1=".12" y1="0" x2=".88" y2="1">
            <stop stopColor={bronze.ring} />
            <stop offset=".13" stopColor={silver.ring} />
            <stop offset=".29" stopColor={bronze.ring} />
            <stop offset=".45" stopColor={bronze.glyph} />
            <stop offset=".62" stopColor={silver.glyph} />
            <stop offset=".76" stopColor={bronze.ring} />
            <stop offset=".85" stopColor={silver.ring} />
            <stop offset="1" stopColor={bronze.rim[1]} />
          </linearGradient>
        </defs>
        <g stroke={`url(#${id})`}>
          <circle cx="50" cy="50" r="48.4" strokeWidth="2.6" />
          <circle cx="50" cy="50" r={FACE_RADIUS} strokeWidth=".65" />
        </g>
        <circle cx="50" cy="50" r="47.65" stroke={bronze.glyph} strokeWidth=".4" opacity=".55" />
        <circle cx="50" cy="50" r="49.25" stroke={silver.ring} strokeWidth=".5" opacity=".6" />
      </svg>
    </span>
  );
}
