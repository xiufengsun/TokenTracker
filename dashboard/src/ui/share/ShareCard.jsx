import React, { forwardRef } from "react";
import { copy } from "../../lib/copy";
import { StatsCard } from "./variants/StatsCard";
import { OrbitCard } from "./variants/OrbitCard";
import { AnnualReportCard } from "./variants/AnnualReportCard.jsx";
import { SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT, VARIANT_SIZES } from "./share-card-constants";

export const SHARE_VARIANTS = [
  { id: "stats", labelKey: "share.variant.stats" },
  { id: "orbit", labelKey: "share.variant.orbit" },
  { id: "annual-report", labelKey: "share.variant.neon" },
];

const VARIANT_MAP = {
  stats: StatsCard,
  orbit: OrbitCard,
  "annual-report": AnnualReportCard,
};

export function getVariantSize(variant) {
  const s = VARIANT_SIZES[variant];
  return s || { width: SHARE_CARD_WIDTH, height: SHARE_CARD_HEIGHT };
}

export function getShareVariantLabel(variant) {
  const match = SHARE_VARIANTS.find((item) => item.id === variant);
  if (!match?.labelKey) return variant;
  return copy(match.labelKey);
}

export const ShareCard = forwardRef(function ShareCard({ data, variant }, ref) {
  const CardComponent = VARIANT_MAP[variant] || OrbitCard;
  const { width, height } = getVariantSize(variant);
  return (
    <div
      ref={ref}
      data-share-card="true"
      style={{
        width,
        height,
        position: "relative",
        overflow: "hidden",
        boxSizing: "border-box",
      }}
    >
      <CardComponent data={data} />
    </div>
  );
});
