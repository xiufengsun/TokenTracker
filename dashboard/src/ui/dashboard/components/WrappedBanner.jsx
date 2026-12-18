import React from "react";
import { ArrowUpRight } from "lucide-react";
import { WrappedLink } from "../../../components/WrappedLink.jsx";
import { copy } from "../../../lib/copy";
import { useWrappedSource } from "../../../hooks/use-wrapped-report";
import { useWrappedYear } from "../../../lib/wrapped-year";
import { AnnualCoin } from "../../achievements/AnnualCoin.jsx";
import emblems from "../../../../../src/lib/wrapped/emblems.json";
import "./wrapped-banner.css";

// Decorative cover art only. Resolve the viewer's year and badge when they open the report.
const cover = { emblem: emblems.token_titan };

export function WrappedBanner({ to }) {
  const source = useWrappedSource();
  const year = useWrappedYear(source);
  return (
    <WrappedLink className="tt-wrapped-banner" to={to} draggable={false}>
      <span className="tt-wrapped-heading">
        <time dateTime={String(year)}>{year}</time>
        <span>{copy("wrapped.open")}<ArrowUpRight aria-hidden strokeWidth={1.6} size={18} /></span>
      </span>
      <span aria-hidden="true" className="tt-wrapped-orbit">
        <AnnualCoin design={cover} className="size-full" />
      </span>
    </WrappedLink>
  );
}
