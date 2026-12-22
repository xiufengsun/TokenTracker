import React from "react";
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";

/**
 * Brand SVGs that ship as solid black/dark glyphs (no built-in light variant).
 * Invert them in dark mode so the icon stays visible on a dark background.
 */
const INVERT_IN_DARK = new Set([
  "/brand-logos/cursor.svg",
  "/brand-logos/grok.svg",
  "/brand-logos/kimi.svg",
  "/brand-logos/kiro.svg",
  "/brand-logos/copilot.svg",
  "/brand-logos/hermes.svg",
]);

/**
 * Single provider column header: brand icon + label from copy registry.
 */
export function LeaderboardProviderColumnHeader({ iconSrc, label, source }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {iconSrc ? (
        <img
          src={iconSrc}
          alt=""
          width={16}
          height={16}
          className={`h-4 w-4 shrink-0 object-contain opacity-90 ${
            INVERT_IN_DARK.has(iconSrc) ? "dark:invert" : ""
          }`}
        />
      ) : null}
      {!iconSrc && source && <ProviderIcon provider={source} />}
      <span className="max-w-36 truncate">{label}</span>
    </span>
  );
}
